/**
 * Component: Download Torrent Processor Tests
 * Documentation: documentation/backend/services/jobs.md
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPrismaMock } from '../helpers/prisma';
import { createJobQueueMock } from '../helpers/job-queue';
import { DownloadSourceError, UnusableDownloadSourceError } from '@/lib/interfaces/download-client.interface';

const prismaMock = createPrismaMock();
const configMock = vi.hoisted(() => ({
  get: vi.fn(),
  getMany: vi.fn().mockResolvedValue({ prowlarr_api_key: null }),
}));
const jobQueueMock = createJobQueueMock();
const qbtMock = vi.hoisted(() => ({ addTorrent: vi.fn() }));
const sabMock = vi.hoisted(() => ({ addNZB: vi.fn() }));

const downloadClientManagerMock = vi.hoisted(() => ({
  getClientForProtocol: vi.fn(),
  getClientServiceForProtocol: vi.fn(),
}));

vi.mock('@/lib/db', () => ({
  prisma: prismaMock,
}));

vi.mock('@/lib/services/config.service', () => ({
  getConfigService: () => configMock,
}));

vi.mock('@/lib/services/download-client-manager.service', () => ({
  getDownloadClientManager: () => downloadClientManagerMock,
}));

vi.mock('@/lib/services/job-queue.service', () => ({
  getJobQueueService: () => jobQueueMock,
}));

vi.mock('@/lib/integrations/qbittorrent.service', () => ({
  getQBittorrentService: () => qbtMock,
}));

vi.mock('@/lib/integrations/sabnzbd.service', () => ({
  getSABnzbdService: () => sabMock,
}));

vi.mock('@/lib/integrations/prowlarr.service', () => ({
  ProwlarrService: {
    isNZBResult: vi.fn((result: any) => {
      // Detect NZB by URL pattern or protocol field
      return result.downloadUrl?.endsWith('.nzb') || result.protocol === 'usenet';
    }),
  },
}));

describe('processDownloadTorrent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // An active request: the stop guard's conditional status writes match one row
    prismaMock.request.updateMany.mockResolvedValue({ count: 1 });
    // Restore default implementations cleared by clearAllMocks
    configMock.getMany.mockResolvedValue({ prowlarr_api_key: null });
    jobQueueMock.addNotificationJob.mockResolvedValue(undefined);
  });

  const torrentPayload = {
    requestId: 'req-1',
    audiobook: { id: 'a1', title: 'Book', author: 'Author' },
    torrent: {
      indexer: 'Indexer',
      indexerId: 1,
      title: 'Book - Author',
      size: 50 * 1024 * 1024,
      seeders: 10,
      publishDate: new Date(),
      downloadUrl: 'magnet:?xt=urn:btih:abc',
      guid: 'guid-1',
      format: 'M4B',
      protocol: 'torrent',
    },
    jobId: 'job-1',
  };

  const nzbPayload = {
    requestId: 'req-2',
    audiobook: { id: 'a2', title: 'Book2', author: 'Author2' },
    torrent: {
      indexer: 'UsenetIndexer',
      indexerId: 2,
      title: 'Book2 - Author2',
      size: 100 * 1024 * 1024,
      seeders: 0,
      publishDate: new Date(),
      downloadUrl: 'http://indexer.com/download/file.nzb',
      guid: 'guid-2',
      format: 'M4B',
      protocol: 'usenet',
    },
    jobId: 'job-2',
  };

  it('routes torrent downloads to qBittorrent', async () => {
    const qbtClientMock = {
      clientType: 'qbittorrent',
      protocol: 'torrent',
      addDownload: vi.fn().mockResolvedValue({ id: 'hash-1', alreadyInClient: false }),
    };
    downloadClientManagerMock.getClientServiceForProtocol.mockResolvedValue(qbtClientMock);
    downloadClientManagerMock.getClientForProtocol.mockResolvedValue({
      id: 'client-1',
      type: 'qbittorrent',
      enabled: true,
      category: 'readmeabook',
    });
    prismaMock.request.findUnique.mockResolvedValue({ type: 'audiobook', user: { plexUsername: 'testuser' } });
    prismaMock.downloadHistory.create.mockResolvedValue({ id: 'dh-1' });

    const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
    const result = await processDownloadTorrent(torrentPayload);

    expect(result.success).toBe(true);
    expect(downloadClientManagerMock.getClientServiceForProtocol).toHaveBeenCalledWith('torrent');
    expect(qbtClientMock.addDownload).toHaveBeenCalled();
    expect(jobQueueMock.addMonitorJob).toHaveBeenCalledWith(
      'req-1',
      'dh-1',
      'hash-1',
      'qbittorrent',
      3
    );
  });

  it('forwards an automatic grab\'s chain count to the monitor, also after a grab-time fallthrough (#332)', async () => {
    const qbtClientMock = {
      clientType: 'qbittorrent',
      protocol: 'torrent',
      addDownload: vi.fn()
        .mockRejectedValueOnce(new DownloadSourceError('Grab failed: source returned HTTP 503', 503, 'https://prowlarr/1/download/busy'))
        .mockResolvedValueOnce({ id: 'hash-2', alreadyInClient: false }),
    };
    downloadClientManagerMock.getClientServiceForProtocol.mockResolvedValue(qbtClientMock);
    downloadClientManagerMock.getClientForProtocol.mockResolvedValue({ id: 'client-1', type: 'qbittorrent', enabled: true });
    prismaMock.request.findUnique.mockResolvedValue({ type: 'audiobook', user: { plexUsername: 'testuser' } });
    prismaMock.downloadHistory.create.mockResolvedValue({ id: 'dh-2' });

    const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
    await processDownloadTorrent({
      ...torrentPayload,
      torrent: { ...torrentPayload.torrent, downloadUrl: 'https://prowlarr/1/download/busy' },
      alternateTorrents: [{ ...torrentPayload.torrent, title: 'Book - Author - Next', guid: 'guid-next' }],
      clientFailures: 1,
    });

    expect(jobQueueMock.addMonitorJob).toHaveBeenCalledTimes(1);
    expect(jobQueueMock.addMonitorJob).toHaveBeenCalledWith(
      'req-1', 'dh-2', 'hash-2', 'qbittorrent', 3, undefined, undefined, undefined, undefined, { clientFailures: 1 }
    );
  });

  // #423: provenance comes from the client's own add result
  it.each([
    [false, true],
    [true, false],
    // Fail closed: a result without an explicit false is not counted as RMAB's add
    [undefined, false],
  ])('records alreadyInClient=%s from the add result as addedByRmab=%s', async (alreadyInClient, addedByRmab) => {
    downloadClientManagerMock.getClientServiceForProtocol.mockResolvedValue({
      clientType: 'qbittorrent',
      protocol: 'torrent',
      addDownload: vi.fn().mockResolvedValue({ id: 'hash-1', alreadyInClient }),
    });
    downloadClientManagerMock.getClientForProtocol.mockResolvedValue({ id: 'client-1', type: 'qbittorrent', enabled: true });
    prismaMock.request.findUnique.mockResolvedValue({ type: 'audiobook', user: { plexUsername: 'testuser' } });
    prismaMock.downloadHistory.create.mockResolvedValue({ id: 'dh-1' });

    const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
    const result = await processDownloadTorrent(torrentPayload);

    expect(result.success).toBe(true);
    expect(prismaMock.downloadHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ downloadClientId: 'hash-1', addedByRmab }),
    });
  });

  // #422: a hybrid's client ID is its v2 form; the row's torrentHash stays the v1 info hash
  it('records the v1 info hash from the add result as torrentHash when the client ID differs', async () => {
    downloadClientManagerMock.getClientServiceForProtocol.mockResolvedValue({
      clientType: 'qbittorrent',
      protocol: 'torrent',
      addDownload: vi.fn().mockResolvedValue({ id: 'v2-id', alreadyInClient: false, infoHash: 'v1-hash' }),
    });
    downloadClientManagerMock.getClientForProtocol.mockResolvedValue({ id: 'client-1', type: 'qbittorrent', enabled: true });
    prismaMock.request.findUnique.mockResolvedValue({ type: 'audiobook', user: { plexUsername: 'testuser' } });
    prismaMock.downloadHistory.create.mockResolvedValue({ id: 'dh-1' });

    const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
    await processDownloadTorrent(torrentPayload);

    expect(prismaMock.downloadHistory.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ downloadClientId: 'v2-id', torrentHash: 'v1-hash' }),
    });
  });

  it('routes NZB downloads to SABnzbd', async () => {
    const sabClientMock = {
      clientType: 'sabnzbd',
      protocol: 'usenet',
      addDownload: vi.fn().mockResolvedValue({ id: 'nzb-1', alreadyInClient: false }),
    };
    downloadClientManagerMock.getClientServiceForProtocol.mockResolvedValue(sabClientMock);
    downloadClientManagerMock.getClientForProtocol.mockResolvedValue({
      id: 'client-2',
      type: 'sabnzbd',
      enabled: true,
      category: 'readmeabook',
    });
    prismaMock.request.findUnique.mockResolvedValue({ type: 'audiobook', user: { plexUsername: 'testuser' } });
    prismaMock.downloadHistory.create.mockResolvedValue({ id: 'dh-2' });

    const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
    const result = await processDownloadTorrent(nzbPayload);

    expect(result.success).toBe(true);
    expect(downloadClientManagerMock.getClientServiceForProtocol).toHaveBeenCalledWith('usenet');
    expect(sabClientMock.addDownload).toHaveBeenCalled();
    expect(jobQueueMock.addMonitorJob).toHaveBeenCalledWith(
      'req-2',
      'dh-2',
      'nzb-1',
      'sabnzbd',
      3
    );
  });

  it('throws error when no client configured for protocol', async () => {
    downloadClientManagerMock.getClientServiceForProtocol.mockResolvedValue(null);
    prismaMock.request.update.mockResolvedValue({});

    const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');

    await expect(processDownloadTorrent(torrentPayload)).rejects.toThrow(
      'No torrent download client configured'
    );

    expect(downloadClientManagerMock.getClientServiceForProtocol).toHaveBeenCalledWith('torrent');
  });

  it('detects protocol from result and routes appropriately', async () => {
    // Torrent result
    const qbtClientMock = {
      clientType: 'qbittorrent',
      protocol: 'torrent',
      addDownload: vi.fn().mockResolvedValue({ id: 'hash-1', alreadyInClient: false }),
    };
    downloadClientManagerMock.getClientServiceForProtocol.mockResolvedValueOnce(qbtClientMock);
    downloadClientManagerMock.getClientForProtocol.mockResolvedValueOnce({
      id: 'client-1',
      type: 'qbittorrent',
      enabled: true,
      category: 'readmeabook',
    });
    prismaMock.request.findUnique.mockResolvedValue({ type: 'audiobook', user: { plexUsername: 'testuser' } });
    prismaMock.downloadHistory.create.mockResolvedValue({ id: 'dh-1' });

    const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
    await processDownloadTorrent(torrentPayload);

    expect(downloadClientManagerMock.getClientServiceForProtocol).toHaveBeenCalledWith('torrent');

    // NZB result
    const sabClientMock = {
      clientType: 'sabnzbd',
      protocol: 'usenet',
      addDownload: vi.fn().mockResolvedValue({ id: 'nzb-1', alreadyInClient: false }),
    };
    downloadClientManagerMock.getClientServiceForProtocol.mockResolvedValueOnce(sabClientMock);
    downloadClientManagerMock.getClientForProtocol.mockResolvedValueOnce({
      id: 'client-2',
      type: 'sabnzbd',
      enabled: true,
      category: 'readmeabook',
    });
    prismaMock.downloadHistory.create.mockResolvedValue({ id: 'dh-2' });

    await processDownloadTorrent(nzbPayload);

    expect(downloadClientManagerMock.getClientServiceForProtocol).toHaveBeenCalledWith('usenet');
  });

  describe('candidate fallback', () => {
    const closeCandidate = {
      indexer: 'IndexerB',
      indexerId: 2,
      title: 'Book - Author (alt)',
      size: 48 * 1024 * 1024,
      seeders: 8,
      publishDate: new Date(),
      downloadUrl: 'magnet:?xt=urn:btih:def',
      guid: 'guid-alt',
      format: 'M4B',
      protocol: 'torrent',
      score: 91,
      finalScore: 101.8,
    };

    const farCandidate = {
      ...closeCandidate,
      guid: 'guid-far',
      title: 'Book - Author (poor match)',
      score: 40,
      finalScore: 55,
    };

    const payloadWithCandidates = {
      ...torrentPayload,
      torrent: { ...torrentPayload.torrent, score: 91, finalScore: 101.9 },
      candidates: [closeCandidate, farCandidate],
    };

    function mockQbtClient(addDownload: ReturnType<typeof vi.fn>) {
      const qbtClientMock = { clientType: 'qbittorrent', protocol: 'torrent', addDownload };
      downloadClientManagerMock.getClientServiceForProtocol.mockResolvedValue(qbtClientMock);
      downloadClientManagerMock.getClientForProtocol.mockResolvedValue({
        id: 'client-1',
        type: 'qbittorrent',
        enabled: true,
        category: 'readmeabook',
      });
    }

    it('falls back to a close-scoring candidate when the top result fails for a non-transient reason', async () => {
      const addDownload = vi.fn()
        .mockRejectedValueOnce(new DownloadSourceError('Failed to download torrent: HTTP 404', 404, 'https://indexer.example/release'))
        .mockResolvedValueOnce({ id: 'hash-alt', alreadyInClient: false });
      mockQbtClient(addDownload);
      prismaMock.request.update.mockResolvedValue({ type: 'audiobook', user: { plexUsername: 'testuser' } });
      prismaMock.downloadHistory.create.mockResolvedValue({ id: 'dh-alt' });

      const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
      const result = await processDownloadTorrent(payloadWithCandidates);

      expect(result.success).toBe(true);
      expect(addDownload).toHaveBeenCalledTimes(2);
      // The successful attempt used the close candidate's download URL
      expect(addDownload).toHaveBeenLastCalledWith('magnet:?xt=urn:btih:def', expect.anything());
      expect(prismaMock.request.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'failed' }) })
      );
    });

    it('does not fall back to a candidate scored far below the original pick', async () => {
      prismaMock.blockedRelease.count.mockResolvedValue(7);
      const addDownload = vi.fn().mockRejectedValue(new DownloadSourceError('Failed to download torrent: HTTP 404', 404, 'https://indexer.example/release'));
      mockQbtClient(addDownload);
      prismaMock.request.update.mockResolvedValue({ type: 'audiobook', user: { plexUsername: 'testuser' } });

      const payloadOnlyFarCandidate = {
        ...torrentPayload,
        torrent: { ...torrentPayload.torrent, score: 91, finalScore: 101.9 },
        candidates: [farCandidate],
      };

      const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
      await expect(processDownloadTorrent(payloadOnlyFarCandidate)).rejects.toThrow('HTTP 404');

      // Only the original result was attempted — the poor-scoring candidate was skipped
      expect(addDownload).toHaveBeenCalledTimes(1);
      expect(prismaMock.request.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'failed' }) })
      );
    });

    it('blocks failing releases and queues a fresh ebook search when all attempts fail', async () => {
      const addDownload = vi.fn().mockRejectedValue(new DownloadSourceError('Failed to download torrent: HTTP 404', 404, 'https://indexer.example/release'));
      mockQbtClient(addDownload);
      prismaMock.request.update.mockResolvedValue({ type: 'ebook', user: { plexUsername: 'testuser' } });
      prismaMock.blockedRelease.upsert.mockResolvedValue({ createdAt: new Date() });
      prismaMock.blockedRelease.count.mockResolvedValue(2);
      prismaMock.request.findUnique.mockResolvedValue({
        id: 'req-1',
        type: 'ebook',
        audiobook: { audibleAsin: 'ASIN-1' },
      });

      const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
      const result = await processDownloadTorrent(payloadWithCandidates);

      // Original + close candidate attempted (far candidate gated by score)
      expect(addDownload).toHaveBeenCalledTimes(2);
      // Both failing releases were grab-blocked with the indexer recorded
      expect(prismaMock.blockedRelease.upsert).toHaveBeenCalledTimes(2);
      expect(prismaMock.blockedRelease.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: expect.objectContaining({
            source: 'grab_fail',
            indexerId: 1,
            reasonDetail: expect.stringContaining('HTTP 404'),
          }),
        })
      );
      // Request went back to pending and a fresh ebook search was queued
      expect(prismaMock.request.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'pending' }) })
      );
      expect(jobQueueMock.addSearchEbookJob).toHaveBeenCalledWith(
        'req-1',
        expect.objectContaining({ asin: 'ASIN-1' })
      );
      expect(prismaMock.request.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'failed' }) })
      );
      expect(result.requeued).toBe(true);
    });

    it('queues an audiobook search for audiobook requests after grab failure', async () => {
      const addDownload = vi.fn().mockRejectedValue(new DownloadSourceError('Failed to download torrent: HTTP 404', 404, 'https://indexer.example/release'));
      mockQbtClient(addDownload);
      prismaMock.request.update.mockResolvedValue({ type: 'audiobook', user: { plexUsername: 'testuser' } });
      prismaMock.blockedRelease.upsert.mockResolvedValue({ createdAt: new Date() });
      prismaMock.blockedRelease.count.mockResolvedValue(1);
      prismaMock.request.findUnique.mockResolvedValue({
        id: 'req-1',
        type: 'audiobook',
        audiobook: { audibleAsin: 'ASIN-2' },
      });

      const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
      const result = await processDownloadTorrent(payloadWithCandidates);

      expect(jobQueueMock.addSearchJob).toHaveBeenCalledWith(
        'req-1',
        expect.objectContaining({ asin: 'ASIN-2' })
      );
      expect(jobQueueMock.addSearchEbookJob).not.toHaveBeenCalled();
      expect(result.requeued).toBe(true);
    });

    it('fails the request for real once the grab-fail re-search budget is exhausted', async () => {
      const addDownload = vi.fn().mockRejectedValue(new DownloadSourceError('Failed to download torrent: HTTP 404', 404, 'https://indexer.example/release'));
      mockQbtClient(addDownload);
      prismaMock.request.update.mockResolvedValue({ type: 'ebook', user: { plexUsername: 'testuser' } });
      prismaMock.blockedRelease.upsert.mockResolvedValue({ createdAt: new Date() });
      prismaMock.blockedRelease.count.mockResolvedValue(7); // over MAX_GRAB_FAIL_BLOCKS

      const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
      await expect(processDownloadTorrent(payloadWithCandidates)).rejects.toThrow('HTTP 404');

      expect(jobQueueMock.addSearchEbookJob).not.toHaveBeenCalled();
      expect(jobQueueMock.addSearchJob).not.toHaveBeenCalled();
      expect(prismaMock.request.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'failed' }) })
      );
    });

    it('stops trying candidates and lets Bull retry on a transient connection error', async () => {
      const connectionError = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      const addDownload = vi.fn().mockRejectedValue(connectionError);
      mockQbtClient(addDownload);
      prismaMock.request.update.mockResolvedValue({ type: 'audiobook', user: { plexUsername: 'testuser' } });

      const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
      await expect(processDownloadTorrent(payloadWithCandidates)).rejects.toThrow('ECONNREFUSED');

      // Bails immediately on the first transient error, no fallback attempts
      expect(addDownload).toHaveBeenCalledTimes(1);
      expect(prismaMock.request.updateMany).not.toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: 'failed' }) })
      );
    });
  });

  it('tries the next ranked release when an indexer grab returns 500', async () => {
    const fallbackTorrent = {
      ...torrentPayload.torrent,
      indexer: 'Healthy Indexer',
      indexerId: 2,
      title: 'Book - Author - Fallback',
      downloadUrl: 'https://prowlarr/2/download/fallback',
      guid: 'guid-fallback',
    };
    const qbtClientMock = {
      clientType: 'qbittorrent',
      protocol: 'torrent',
      addDownload: vi.fn()
        .mockRejectedValueOnce(new DownloadSourceError(
          'Grab failed: source returned HTTP 500',
          500,
          'https://prowlarr/1/download/limited'
        ))
        .mockResolvedValueOnce({ id: 'fallback-hash', alreadyInClient: false }),
    };
    downloadClientManagerMock.getClientServiceForProtocol.mockResolvedValue(qbtClientMock);
    downloadClientManagerMock.getClientForProtocol.mockResolvedValue({
      id: 'client-1',
      type: 'qbittorrent',
      enabled: true,
      category: 'readmeabook',
    });
    prismaMock.request.findUnique.mockResolvedValue({
      type: 'audiobook',
      user: { plexUsername: 'testuser' },
    });
    prismaMock.downloadHistory.create.mockResolvedValue({ id: 'dh-fallback' });

    const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
    const result = await processDownloadTorrent({
      ...torrentPayload,
      torrent: {
        ...torrentPayload.torrent,
        downloadUrl: 'https://prowlarr/1/download/limited',
      },
      candidates: [fallbackTorrent],
    });

    expect(result.success).toBe(true);
    expect(result.torrent.title).toBe(fallbackTorrent.title);
    expect(qbtClientMock.addDownload).toHaveBeenNthCalledWith(
      1,
      'https://prowlarr/1/download/limited',
      expect.anything()
    );
    expect(qbtClientMock.addDownload).toHaveBeenNthCalledWith(
      2,
      fallbackTorrent.downloadUrl,
      expect.anything()
    );
    expect(prismaMock.downloadHistory.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          indexerName: 'Healthy Indexer',
          torrentName: fallbackTorrent.title,
          downloadClientId: 'fallback-hash',
        }),
      })
    );
  });

  it('leaves the request retryable when every ranked grab is temporarily unavailable', async () => {
    const qbtClientMock = {
      clientType: 'qbittorrent',
      protocol: 'torrent',
      addDownload: vi.fn().mockRejectedValue(new DownloadSourceError(
        'Grab failed: source returned HTTP 429',
        429,
        'https://prowlarr/1/download/limited'
      )),
    };
    downloadClientManagerMock.getClientServiceForProtocol.mockResolvedValue(qbtClientMock);
    downloadClientManagerMock.getClientForProtocol.mockResolvedValue({
      id: 'client-1',
      type: 'qbittorrent',
      enabled: true,
      category: 'readmeabook',
    });
    prismaMock.request.findUnique.mockResolvedValue({
      type: 'audiobook',
      user: { plexUsername: 'testuser' },
    });

    const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
    await expect(processDownloadTorrent({
      ...torrentPayload,
      torrent: {
        ...torrentPayload.torrent,
        downloadUrl: 'https://prowlarr/1/download/limited',
      },
    })).rejects.toThrow('Indexer returned HTTP 429');

    expect(prismaMock.request.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'failed' }) })
    );
    expect(prismaMock.downloadHistory.create).not.toHaveBeenCalled();
  });

  const setupQbit = (addDownload: ReturnType<typeof vi.fn>) => {
    downloadClientManagerMock.getClientServiceForProtocol.mockResolvedValue({ clientType: 'qbittorrent', protocol: 'torrent', addDownload });
    downloadClientManagerMock.getClientForProtocol.mockResolvedValue({ id: 'client-1', type: 'qbittorrent', enabled: true, category: 'readmeabook' });
    prismaMock.request.findUnique.mockResolvedValue({ type: 'audiobook', user: { plexUsername: 'testuser' } });
    prismaMock.downloadHistory.create.mockResolvedValue({ id: 'dh-1' });
  };
  const second = { ...torrentPayload.torrent, title: 'Second', guid: 'guid-2', downloadUrl: 'magnet:?xt=urn:btih:def' };

  it('skips a release with a malformed magnet before trying any client', async () => {
    const addDownload = vi.fn().mockResolvedValue({ id: 'hash-2', alreadyInClient: false });
    setupQbit(addDownload);

    const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
    const result = await processDownloadTorrent({
      ...torrentPayload,
      torrent: { ...torrentPayload.torrent, downloadUrl: 'magnet:?xt=urn:btih:abc\nhttp://x.example/y' },
      alternateTorrents: [second],
    } as any);

    expect(result.success).toBe(true);
    expect(addDownload).toHaveBeenCalledTimes(1);
    expect(addDownload.mock.calls[0][0]).toBe('magnet:?xt=urn:btih:def');
  });

  it('ignores null alternates instead of crashing', async () => {
    const addDownload = vi.fn().mockResolvedValue({ id: 'hash-1', alreadyInClient: false });
    setupQbit(addDownload);

    const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
    const result = await processDownloadTorrent({ ...torrentPayload, alternateTorrents: [null, second] } as any);

    expect(result.success).toBe(true);
    expect(addDownload).toHaveBeenCalledTimes(1);
  });

  it('skips a release whose source is unusable and grabs the next one', async () => {
    const addDownload = vi.fn()
      .mockRejectedValueOnce(new UnusableDownloadSourceError('Invalid redirect location: magnet:'))
      .mockResolvedValueOnce({ id: 'hash-2', alreadyInClient: false });
    setupQbit(addDownload);

    const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
    const result = await processDownloadTorrent({ ...torrentPayload, alternateTorrents: [second] } as any);

    expect(result.success).toBe(true);
    expect(addDownload).toHaveBeenCalledTimes(2);
  });

  it('keeps an earlier temporary failure retryable when the last release is unusable', async () => {
    const addDownload = vi.fn()
      .mockRejectedValueOnce(new DownloadSourceError('Grab failed: source returned HTTP 429', 429, 'https://prowlarr'))
      .mockRejectedValueOnce(new UnusableDownloadSourceError('Invalid redirect location: magnet:'));
    setupQbit(addDownload);

    const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
    await expect(processDownloadTorrent({ ...torrentPayload, alternateTorrents: [second] } as any))
      .rejects.toThrow('HTTP 429');

    expect(prismaMock.request.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: 'failed' }) })
    );
  });

  describe('cancelled or deleted requests', () => {
    const liveOnly = { id: 'req-1', deletedAt: null, status: { not: 'cancelled' } };

    it('adds nothing to the client when the request was cancelled before the job ran', async () => {
      // e.g. cancelled during the search, or between Bull retries
      prismaMock.request.updateMany.mockResolvedValue({ count: 0 });
      // The shape main's plain update returned, so a run on main reaches the client call
      prismaMock.request.update.mockResolvedValue({ type: 'audiobook', user: { plexUsername: 'testuser' } });
      const addDownload = vi.fn().mockResolvedValue({ id: 'hash-1', alreadyInClient: false });
      setupQbit(addDownload);

      const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
      const result = await processDownloadTorrent(torrentPayload);

      expect(addDownload).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: true, requestId: 'req-1' });
      expect(prismaMock.request.updateMany).toHaveBeenCalledWith(expect.objectContaining({
        where: liveOnly,
        data: expect.objectContaining({ status: 'downloading' }),
      }));
      expect(prismaMock.request.update).not.toHaveBeenCalled();
      expect(prismaMock.downloadHistory.create).not.toHaveBeenCalled();
      expect(jobQueueMock.addMonitorJob).not.toHaveBeenCalled();
    });

    it('leaves a cancel that lands during a permanent add failure in place', async () => {
      downloadClientManagerMock.getClientServiceForProtocol.mockResolvedValue(null);
      // 'downloading' claim matches; the 'failed' write matches nothing (cancelled meanwhile)
      prismaMock.request.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });

      const { processDownloadTorrent } = await import('@/lib/processors/download-torrent.processor');
      await expect(processDownloadTorrent(torrentPayload)).rejects.toThrow('No torrent download client configured');

      expect(prismaMock.request.update).not.toHaveBeenCalled();
      expect(prismaMock.request.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
        where: liveOnly,
        data: expect.objectContaining({ status: 'failed' }),
      }));
      expect(prismaMock.request.update).not.toHaveBeenCalled();
    });
  });
});
