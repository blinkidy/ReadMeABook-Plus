/**
 * Component: Request Creator Service
 * Documentation: documentation/backend/services/goodreads-sync.md
 *
 * Shared request-creation logic used by the API route, Discord `/request` and the automatic callers (shelf sync,
 * watched lists: `automatic: true`).
 * Encapsulates: duplicate detection, library check, Audnexus enrichment (the book's title and author
 * come from the looked-up metadata; the caller's values only fill a new book the lookup knows nothing of),
 * audiobook record creation, approval flow, notification queuing, and search job triggering.
 * Cover: a user's request takes the looked-up cover, else a sent one only on an Audible image host or a
 * cached thumbnail (coverForRequestedBook); automatic callers store the cover they found (sanitized).
 * Access request (#624, library-access.service): a manual request for a book in the library while ABS requester
 * tags are on; no search, no release gate; auto-approval grants it at once (request-approval-access).
 */

import { prisma } from '@/lib/db';
import { getJobQueueService } from '@/lib/services/job-queue.service';
import { findBookOrbitMatch } from '@/lib/utils/audiobook-matcher';
import { RMABLogger } from '@/lib/utils/logger';
import { shouldWaitForRelease } from '@/lib/services/release-gate';
import { seedAsin, getSiblingAsins } from '@/lib/services/works.service';
import { isLibraryCoverSource, sanitizeCoverArtUrl } from '@/lib/utils/cover-art-url';
import { createRequestReplacing, RE_REQUESTABLE_STATUSES, RequestAlreadyReplacedError } from '@/lib/services/request-rerequest';
import { decideAutoReRequest, removedFromLibrarySkip, type AutoReRequestGo } from '@/lib/services/auto-rerequest';
import { coverForRequestedBook, detailsForNewBook, lookedUpTitleAuthorUpdates, lookUpBookDetails, type BookDetailsSource } from '@/lib/services/request-book-details';
import { resolveAutoApprove } from '@/lib/utils/permissions';
import { accessRequestRefusal, ALREADY_AVAILABLE, grantable, libraryHolding } from '@/lib/services/library-access.service';
import { grantAccessRequest } from '@/lib/services/request-approval-access';

const logger = RMABLogger.create('RequestCreator');

export interface CreateRequestInput {
  /** Omitted for books sourced outside Audible (e.g. Hardcover search) that have no audiobook edition. */
  asin?: string;
  title: string;
  author: string;
  narrator?: string;
  description?: string;
  coverArtUrl?: string;
}

export interface CreateRequestOptions {
  skipAutoSearch?: boolean;
  /** When true, skip the per-user ignore list check (used for manual requests) */
  bypassIgnore?: boolean;
  /** Discovery swipes skip owned titles even when library access requests are enabled. */
  allowLibraryAccess?: boolean;
  /** Request media type. EPUB maps to the existing first-class ebook request pipeline. */
  mediaType?: 'audiobook' | 'epub';
  /**
   * Shelf sync and watched lists: never replace a cancelled request, back off on failures (auto-rerequest.ts);
   * the cover they pass is stored as found (sanitized) rather than through coverForRequestedBook
   */
  automatic?: boolean;
  /** Mark the request Explicit (#542); a re-request keeps the replaced request's mark either way */
  explicit?: boolean;
}

export type CreateRequestResult =
  /** `accessTagged`: set for a granted access request (true: the requester's tag is on the ABS item). */
  | { success: true; request: any; accessTagged?: boolean }
  | { success: false; reason: 'already_available' | 'access_unavailable' | 'being_processed' | 'duplicate' | 'user_not_found' | 'ignored' | 'cancelled_by_user' | 'retry_not_due' | 'removed_from_library'; message: string };

/**
 * Create a request for a user, with full duplicate detection, library checks,
 * Audnexus enrichment, approval flow, notifications, and search job triggering.
 */
export async function createRequestForUser(
  userId: string,
  audiobook: CreateRequestInput,
  options: CreateRequestOptions = {}
): Promise<CreateRequestResult> {
  const { skipAutoSearch = false, bypassIgnore = false, automatic = false, mediaType = 'audiobook' } = options;

  const requestType = mediaType === 'epub' ? 'ebook' : 'audiobook';
  const asin = audiobook.asin?.trim() || null;
  let accessRequest = false;

  if (requestType === 'audiobook') {
    if (!asin) {
      return { success: false, reason: 'duplicate', message: 'Audiobook requests require an ASIN' };
    }

    // Check for existing active request (downloaded/available) for this ASIN
    const existingActiveRequest = await prisma.request.findFirst({
      where: {
        audiobook: { audibleAsin: asin },
        type: 'audiobook',
        status: { in: ['downloaded', 'available'] },
        deletedAt: null,
        accessRequest: false, // an access request never holds the book (#624)
      },
    });

    if (existingActiveRequest && existingActiveRequest.status !== 'available') {
      return { success: false, reason: 'being_processed', message: 'This audiobook is being processed and will be available soon' };
    }

    // A book removed from the library comes back only through a manual request (#214)
    const removedSkip = automatic && !existingActiveRequest ? await removedFromLibrarySkip(asin) : null;
    if (removedSkip) return removedSkip;

    // Already in the library (an available request, or a library match): refused, or an access request
    const holding = await libraryHolding(
      { asin, title: audiobook.title, author: audiobook.author, narrator: audiobook.narrator },
      Boolean(existingActiveRequest)
    );
    if (holding) {
      // Only an exact ASIN match (or a request row) makes an access request; a looser match gets main's answer
      const refusal = automatic || options.allowLibraryAccess === false || !grantable(holding) ? ALREADY_AVAILABLE : await accessRequestRefusal(userId, asin);
      if (refusal) return refusal;
    }
    accessRequest = holding !== null;

    // Check per-user ignore list (skipped for manual requests via bypassIgnore)
    if (!bypassIgnore) {
      const isIgnored = await checkIgnoreList(userId, asin);
      if (isIgnored) {
        return {
          success: false,
          reason: 'ignored',
          message: 'This audiobook is on your ignore list',
        };
      }
    }
  } else {
    // Books with no ASIN (e.g. Hardcover-sourced, no audiobook edition) are
    // matched by title+author instead, since there's no audibleAsin to key on.
    const existingFulfilledEbook = await prisma.request.findFirst({
      where: {
        type: 'ebook',
        status: { in: ['available', 'downloaded'] },
        deletedAt: null,
        audiobook: asin
          ? { audibleAsin: asin }
          : {
              audibleAsin: null,
              title: { equals: audiobook.title, mode: 'insensitive' },
              author: { equals: audiobook.author, mode: 'insensitive' },
            },
      },
    });

    if (existingFulfilledEbook) {
      return {
        success: false,
        reason: 'already_available',
        message: 'This EPUB is already available in your BookOrbit library',
      };
    }

    const bookOrbitMatch = await findBookOrbitMatch({
      asin: asin || '',
      title: audiobook.title,
      author: audiobook.author,
      narrator: audiobook.narrator,
    });

    if (bookOrbitMatch) {
      return {
        success: false,
        reason: 'already_available',
        message: 'This EPUB is already available in your BookOrbit library',
      };
    }
  }

  // Fetch full details from Audnexus (Audible catalog fallback) for title/author/year/series/releaseDate
  let lookedUp: BookDetailsSource | null = null;
  let year: number | undefined;
  let series: string | undefined;
  let seriesPart: string | undefined;
  let seriesAsin: string | undefined;
  let releaseDate: Date | null = null;
  if (asin) {
    try {
      const audnexusData = await lookUpBookDetails(asin);
      lookedUp = audnexusData;

      if (audnexusData?.releaseDate) {
        try {
          const parsed = new Date(audnexusData.releaseDate);
          if (!isNaN(parsed.getTime())) {
            releaseDate = parsed;
            const releaseYear = parsed.getFullYear();
            if (!isNaN(releaseYear)) {
              year = releaseYear;
            }
          }
        } catch {
          // Ignore parse errors
        }
      }
      if (audnexusData?.series) series = audnexusData.series;
      if (audnexusData?.seriesPart) seriesPart = audnexusData.seriesPart;
      if (audnexusData?.seriesAsin) seriesAsin = audnexusData.seriesAsin;
    } catch (error) {
      logger.warn(`Failed to fetch Audnexus data for ASIN ${asin}: ${error instanceof Error ? error.message : 'Unknown error'}`);
    }
  }

  // Cover: a user's request takes the looked-up cover, else a sent Audible image (or cached thumbnail), else none
  const safeCoverArtUrl = automatic || !asin
    ? sanitizeCoverArtUrl(audiobook.coverArtUrl)
    : coverForRequestedBook(lookedUp, audiobook.coverArtUrl);

  // Find or create audiobook record. Books with no ASIN are matched by
  // exact title+author instead, since there's nothing else to key on.
  let audiobookRecord = asin
    ? await prisma.audiobook.findFirst({ where: { audibleAsin: asin } })
    : await prisma.audiobook.findFirst({
        where: {
          audibleAsin: null,
          title: { equals: audiobook.title, mode: 'insensitive' },
          author: { equals: audiobook.author, mode: 'insensitive' },
        },
      });

  if (!audiobookRecord) {
    audiobookRecord = await prisma.audiobook.create({
      data: {
        audibleAsin: asin,
        ...detailsForNewBook(lookedUp, audiobook),
        coverArtUrl: safeCoverArtUrl,
        year,
        series,
        seriesPart,
        seriesAsin,
        status: 'requested',
      },
    });
    logger.debug(`Created audiobook ${audiobookRecord.id} for ${asin ? `ASIN ${asin}` : 'title/author (no ASIN)'}`);
  } else {
    // Update existing record with clean metadata (e.g. Audnexus title replacing Goodreads title);
    // the saved title and author change only to looked-up values, never to the caller's
    const updates: Record<string, any> = { ...lookedUpTitleAuthorUpdates(lookedUp, audiobookRecord) };
    // Fill a missing cover, or upgrade one the library can't use (e.g. a shelf-sync fallback) to one it can
    const existingCover = sanitizeCoverArtUrl(audiobookRecord.coverArtUrl);
    if (safeCoverArtUrl && (!existingCover || (!isLibraryCoverSource(existingCover) && isLibraryCoverSource(safeCoverArtUrl)))) {
      updates.coverArtUrl = safeCoverArtUrl;
    }
    if (year) updates.year = year;
    if (series) updates.series = series;
    if (seriesPart) updates.seriesPart = seriesPart;
    if (seriesAsin) updates.seriesAsin = seriesAsin;

    if (Object.keys(updates).length > 0) {
      audiobookRecord = await prisma.audiobook.update({
        where: { id: audiobookRecord.id },
        data: updates,
      });
    }
  }

  // Seed works table for cross-ASIN matching (Layer 2: request-time seeding).
  // Skipped for books with no ASIN — nothing to seed against.
  if (asin) {
    seedAsin(
      asin,
      audiobookRecord.title,
      audiobookRecord.author,
      audiobookRecord.narrator || undefined,
      undefined // duration not available at request time
    ).catch(() => {});
  }

  // Check if user already has an active request for this audiobook
  const existingRequest = await prisma.request.findFirst({
    where: {
      userId,
      audiobookId: audiobookRecord.id,
      type: requestType,
      deletedAt: null,
    },
  });

  // A failed/warn/cancelled request is replaced by the new one (atomically, below),
  // keeping its blocklist; it is not touched until the new request is created
  let replacesRequest: { id: string; customSearchTerms: string | null; explicit: boolean } | null = null;
  let autoReRequest: AutoReRequestGo | undefined; // set only by automatic callers; user requests start at count 0
  if (existingRequest) {
    if (!RE_REQUESTABLE_STATUSES.includes(existingRequest.status)) {
      return {
        success: false,
        reason: 'duplicate',
        message: requestType === 'ebook'
          ? 'You have already requested this EPUB'
          : 'You have already requested this audiobook',
      };
    }
    if (automatic) {
      const decision = await decideAutoReRequest(existingRequest, audiobookRecord.title);
      if (decision.skip) return decision.skip;
      autoReRequest = decision;
    }
    replacesRequest = { id: existingRequest.id, customSearchTerms: existingRequest.customSearchTerms ?? null, explicit: existingRequest.explicit === true };
  }

  // Check ANY user's active request for same audiobook (avoid duplicate processing)
  const anyActiveRequest = await prisma.request.findFirst({
    where: {
      audiobookId: audiobookRecord.id,
      type: requestType,
      accessRequest: false,
      status: { notIn: ['failed', 'warn', 'cancelled', 'available', 'downloaded'] },
      deletedAt: null,
    },
  });

  // Another user's request never blocks an access request (the book is already here)
  if (anyActiveRequest && anyActiveRequest.userId !== userId && !accessRequest) {
    return {
      success: false,
      reason: 'being_processed',
      message: requestType === 'ebook'
        ? 'This EPUB is already being requested by another user'
        : 'This audiobook is already being requested by another user',
    };
  }

  let shouldTriggerSearch = !skipAutoSearch;

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { role: true, autoApproveRequests: true, plexUsername: true },
  });

  if (!user) {
    return { success: false, reason: 'user_not_found', message: 'User not found' };
  }

  const needsApproval = !(await resolveAutoApprove(user.role, user.autoApproveRequests));

  // Evaluate release-date gate (skip-unreleased-auto-search); admin approval applies the same check
  const releaseGateSkip = requestType === 'audiobook' && !needsApproval && !skipAutoSearch && !accessRequest && await shouldWaitForRelease(releaseDate);

  let initialStatus: string;
  if (needsApproval || accessRequest) {
    // An access request waits here even when auto-approved: it is granted right after creation
    initialStatus = 'awaiting_approval';
    shouldTriggerSearch = false;
  } else if (skipAutoSearch) {
    initialStatus = 'awaiting_search';
  } else if (releaseGateSkip) {
    initialStatus = 'awaiting_release';
    shouldTriggerSearch = false;
  } else {
    initialStatus = 'pending';
  }

  // Create the request (replacing a failed one keeps its blocklist and search terms)
  let newRequest;
  try {
    newRequest = await createRequestReplacing(
      {
        data: {
          userId,
          audiobookId: audiobookRecord.id,
          status: initialStatus,
          type: requestType,
          progress: 0,
          releaseDate,
          // Only an admin clears a mark (#542): a re-request can add one, never drop one.
          // An access request never carries the mark (it would flag a shared library book)
          explicit: !accessRequest && (options.explicit === true || replacesRequest?.explicit === true),
          ...(accessRequest && { accessRequest: true }),
          ...(replacesRequest?.customSearchTerms && { customSearchTerms: replacesRequest.customSearchTerms }),
          ...(autoReRequest && { autoRerequestCount: autoReRequest.nextCount }),
        },
        include: {
          audiobook: true,
          user: { select: { id: true, plexUsername: true } },
        },
      },
      replacesRequest?.id ?? null
    );
  } catch (error) {
    if (error instanceof RequestAlreadyReplacedError) {
      logger.info(`Request ${error.requestId} was re-requested concurrently; not creating a second request`);
      return { success: false, reason: 'duplicate', message: 'You have already requested this audiobook' };
    }
    throw error;
  }
  if (replacesRequest) {
    logger.debug(`Replaced ${existingRequest?.status} request ${replacesRequest.id} with ${newRequest.id} (blocklist carried over)`);
    if (autoReRequest) logger.info(`${autoReRequest.logLine} (new request ${newRequest.id})`);
  }

  if (releaseGateSkip) {
    logger.info(`Skipped auto-search for unreleased book`, {
      gateSource: 'InitialAutoSearch',
      requestId: newRequest.id,
      audiobookTitle: audiobookRecord.title,
      releaseDate: releaseDate?.toISOString() ?? null,
    });
  }

  // Auto-approved access request: granted now. If the book left the library meanwhile, or the grant
  // failed, it stays waiting (pending notification below) and an admin decides it, as for any request.
  if (accessRequest && !needsApproval) {
    try {
      const grant = await grantAccessRequest(newRequest.id, logger);
      if (grant.kind === 'granted') return { success: true, request: accessResponse(grant.request), accessTagged: grant.tagged };
    } catch (error) {
      logger.error(`Access request ${newRequest.id} not granted; it waits for approval`, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  const jobQueue = getJobQueueService();

  // Send notification
  const notificationType = initialStatus === 'awaiting_approval' ? 'request_pending_approval' : 'request_approved';
  const notificationTitle = requestType === 'ebook'
    ? `${audiobookRecord.title} (EPUB)`
    : audiobookRecord.title;
  await jobQueue.addNotificationJob(
    notificationType,
    newRequest.id,
    notificationTitle,
    audiobookRecord.author,
    user.plexUsername || 'Unknown User',
    undefined,
    requestType
  ).catch((error) => {
    logger.error('Failed to queue notification', { error: error instanceof Error ? error.message : String(error) });
  });

  // Trigger search job
  if (shouldTriggerSearch) {
    const searchPayload = {
      id: audiobookRecord.id,
      title: audiobookRecord.title,
      author: audiobookRecord.author,
      asin: audiobookRecord.audibleAsin || undefined,
    };

    if (requestType === 'ebook') {
      await jobQueue.addSearchEbookJob(newRequest.id, searchPayload, 'epub');
    } else {
      await jobQueue.addSearchJob(newRequest.id, searchPayload);
    }
  }

  return { success: true, request: accessRequest ? accessResponse(newRequest) : newRequest };
}

/** An access request's response row: flagged, without the library book's stored path, hash or item id. */
function accessResponse<R extends { audiobook?: object | null }>(request: R) {
  const audiobook = request.audiobook && { ...request.audiobook, filePath: undefined, filesHash: undefined, absItemId: undefined };
  return { ...request, accessRequest: true, audiobook };
}

/**
 * Check if an ASIN (or any of its sibling ASINs via the works table)
 * is on the user's ignore list. Returns true if the book should be blocked.
 */
async function checkIgnoreList(userId: string, asin: string): Promise<boolean> {
  // Direct check: is this exact ASIN ignored?
  const directIgnore = await prisma.ignoredAudiobook.findUnique({
    where: { userId_asin: { userId, asin } },
  });
  if (directIgnore) return true;

  // Works-system expansion: check sibling ASINs
  try {
    const siblingMap = await getSiblingAsins([asin]);
    const siblings = siblingMap.get(asin);
    if (siblings && siblings.length > 0) {
      const siblingIgnore = await prisma.ignoredAudiobook.findFirst({
        where: {
          userId,
          asin: { in: siblings },
        },
      });
      if (siblingIgnore) return true;
    }
  } catch {
    // Works expansion is best-effort — if it fails, only direct check applies
  }

  return false;
}
