import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as Code from '../src/Code.js';

describe('Code.js', () => {
  const mockFile = {
    makeCopy: vi.fn().mockReturnThis(),
    getId: vi.fn().mockReturnValue('mock-temp-id'),
    setTrashed: vi.fn(),
    setSharing: vi.fn(),
  };

  const mockSlide = {
    replaceAllText: vi.fn(),
  };

  const mockPresentation = {
    getSlides: vi.fn().mockReturnValue([mockSlide]),
    saveAndClose: vi.fn(),
  };

  const mockBlob = {
    setName: vi.fn().mockReturnThis(),
    getBytes: vi.fn().mockReturnValue([1, 2, 3]),
  };

  const mockResponse = {
    getBlob: vi.fn().mockReturnValue(mockBlob),
  };

  const mockOutput = {
    setMimeType: vi.fn().mockReturnThis(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockFile.setSharing.mockReset();

    vi.stubGlobal('DriveApp', {
      getFileById: vi.fn().mockReturnValue(mockFile),
      getFilesByName: vi.fn().mockReturnValue({ hasNext: () => false, next: () => null }),
      Access: { ANYONE_WITH_LINK: 'ANYONE_WITH_LINK' },
      Permission: { VIEW: 'VIEW' },
    });

    vi.stubGlobal('SlidesApp', {
      openById: vi.fn().mockReturnValue(mockPresentation),
    });

    vi.stubGlobal('ScriptApp', {
      getOAuthToken: vi.fn().mockReturnValue('mock-token'),
    });

    vi.stubGlobal('UrlFetchApp', {
      fetch: vi.fn().mockReturnValue(mockResponse),
    });

    vi.stubGlobal('Utilities', {
      base64Encode: vi.fn().mockReturnValue('mock-base64'),
    });

    vi.stubGlobal('ContentService', {
      createTextOutput: vi.fn().mockReturnValue(mockOutput),
      MimeType: {
        TEXT: 'TEXT_MIME_TYPE',
        JSON: 'JSON_MIME_TYPE',
      },
    });

    // Mock console.error to avoid cluttering test output
    vi.stubGlobal('console', {
      error: vi.fn(),
    });
  });

  describe('doGet', () => {
    it('should use provided title and return base64 encoded image', () => {
      const e = {
        parameter: {
          t: 'Test Title'
        }
      };

      const result = Code.doGet(e);

      expect(DriveApp.getFileById).toHaveBeenCalledWith('19WVKprEJMvo0IRMY2oDEiv0yTnJRq17JpHuDSTAm-ww');
      expect(mockFile.makeCopy).toHaveBeenCalledWith('temp_ogp');
      expect(SlidesApp.openById).toHaveBeenCalledWith('mock-temp-id');
      expect(mockSlide.replaceAllText).toHaveBeenCalledWith('{{title}}', 'Test Title');
      expect(mockPresentation.saveAndClose).toHaveBeenCalled();

      const expectedUrl = 'https://docs.google.com/presentation/d/mock-temp-id/export/png';
      expect(UrlFetchApp.fetch).toHaveBeenCalledWith(expectedUrl, {
        headers: { Authorization: 'Bearer mock-token' }
      });

      expect(mockFile.setTrashed).toHaveBeenCalledWith(true);
      expect(Utilities.base64Encode).toHaveBeenCalledWith([1, 2, 3]);
      expect(ContentService.createTextOutput).toHaveBeenCalledWith(JSON.stringify({ png: 'mock-base64' }));
      expect(mockOutput.setMimeType).toHaveBeenCalledWith('JSON_MIME_TYPE');
      expect(result).toBe(mockOutput);
    });

    it('should use default title when none provided', () => {
      const e = {
        parameter: {}
      };

      Code.doGet(e);

      expect(mockSlide.replaceAllText).toHaveBeenCalledWith('{{title}}', 'No Title');
    });

    it('should handle errors and return error JSON', () => {
      const e = {
        parameter: { t: 'Error Test' }
      };

      // Simulate an error in UrlFetchApp.fetch
      UrlFetchApp.fetch.mockImplementation(() => {
        throw new Error('Network error');
      });

      const result = Code.doGet(e);

      expect(console.error).toHaveBeenCalled();
      expect(mockFile.setTrashed).toHaveBeenCalledWith(true); // Ensure cleanup still happens
      expect(ContentService.createTextOutput).toHaveBeenCalledWith(expect.stringContaining('Network error'));
      expect(mockOutput.setMimeType).toHaveBeenCalledWith('JSON_MIME_TYPE');
      expect(result).toBe(mockOutput);
    });

    it('should handle missing event object gracefully', () => {
        Code.doGet(null);
        expect(mockSlide.replaceAllText).toHaveBeenCalledWith('{{title}}', 'No Title');
    });

    it('serves a repeated title from the Drive cache without rendering', () => {
      const cachedFile = {
        getBlob: vi.fn().mockReturnValue({ getBytes: vi.fn().mockReturnValue([9, 9, 9]) }),
      };
      const subfolder = {
        getFilesByName: vi.fn().mockReturnValue({ hasNext: () => true, next: () => cachedFile }),
        createFile: vi.fn(),
      };
      const folder = {
        getFilesByName: vi.fn().mockReturnValue({ hasNext: () => false, next: () => null }),
        getFoldersByName: vi.fn().mockReturnValue({ hasNext: () => true, next: () => subfolder }),
        createFolder: vi.fn(),
        createFile: vi.fn(),
      };
      const template = {
        makeCopy: vi.fn(),
        getParents: vi.fn().mockReturnValue({ hasNext: () => true, next: () => folder }),
      };
      DriveApp.getFileById.mockReturnValue(template);
      Utilities.computeDigest = vi.fn().mockReturnValue([1, 2, 3]);
      Utilities.DigestAlgorithm = { SHA_256: 'SHA_256' };
      Utilities.Charset = { UTF_8: 'UTF_8' };
      Utilities.base64Encode.mockReturnValue('cached-base64');

      Code.doGet({ parameter: { t: 'Test Title' } });

      expect(folder.getFoldersByName).toHaveBeenCalledWith('ogp-png-gas');
      expect(subfolder.getFilesByName).toHaveBeenCalledWith('ogp-cache-010203.png');
      expect(template.makeCopy).not.toHaveBeenCalled();
      expect(SlidesApp.openById).not.toHaveBeenCalled();
      expect(ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ png: 'cached-base64' })
      );
    });

    it('serves a title cached in the parent folder from before the subfolder existed', () => {
      const cachedFile = {
        getBlob: vi.fn().mockReturnValue({ getBytes: vi.fn().mockReturnValue([9, 9, 9]) }),
      };
      const subfolder = {
        getFilesByName: vi.fn().mockReturnValue({ hasNext: () => false, next: () => null }),
        createFile: vi.fn(),
      };
      const folder = {
        getFilesByName: vi.fn().mockReturnValue({ hasNext: () => true, next: () => cachedFile }),
        getFoldersByName: vi.fn().mockReturnValue({ hasNext: () => true, next: () => subfolder }),
        createFolder: vi.fn(),
        createFile: vi.fn(),
      };
      const template = {
        makeCopy: vi.fn(),
        getParents: vi.fn().mockReturnValue({ hasNext: () => true, next: () => folder }),
      };
      DriveApp.getFileById.mockReturnValue(template);
      Utilities.computeDigest = vi.fn().mockReturnValue([1, 2, 3]);
      Utilities.DigestAlgorithm = { SHA_256: 'SHA_256' };
      Utilities.Charset = { UTF_8: 'UTF_8' };
      Utilities.base64Encode.mockReturnValue('cached-base64');

      Code.doGet({ parameter: { t: 'Test Title' } });

      expect(folder.getFilesByName).toHaveBeenCalledWith('ogp-cache-010203.png');
      expect(template.makeCopy).not.toHaveBeenCalled();
      expect(ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ png: 'cached-base64' })
      );
    });

    it('renders on a cache miss and stores the result in the cache subfolder, creating it first', () => {
      const subfolder = {
        getFilesByName: vi.fn().mockReturnValue({ hasNext: () => false, next: () => null }),
        createFile: vi.fn(),
      };
      const folder = {
        getFilesByName: vi.fn().mockReturnValue({ hasNext: () => false, next: () => null }),
        getFoldersByName: vi.fn().mockReturnValue({ hasNext: () => false, next: () => null }),
        createFolder: vi.fn().mockReturnValue(subfolder),
        createFile: vi.fn(),
      };
      mockFile.getParents = vi.fn().mockReturnValue({ hasNext: () => true, next: () => folder });
      Utilities.computeDigest = vi.fn().mockReturnValue([1, 2, 3]);
      Utilities.DigestAlgorithm = { SHA_256: 'SHA_256' };
      Utilities.Charset = { UTF_8: 'UTF_8' };

      Code.doGet({ parameter: { t: 'Test Title' } });

      expect(mockFile.makeCopy).toHaveBeenCalledWith('temp_ogp');
      expect(folder.createFolder).toHaveBeenCalledWith('ogp-png-gas');
      expect(subfolder.createFile).toHaveBeenCalled();
      expect(folder.createFile).not.toHaveBeenCalled();
      expect(ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ png: 'mock-base64' })
      );
    });

    it('format=url returns only the export URL without UrlFetch', () => {
      Code.doGet({ parameter: { t: 'Test Title', format: 'url' } });

      expect(mockFile.makeCopy).toHaveBeenCalledWith('temp_ogp_url');
      expect(mockSlide.replaceAllText).toHaveBeenCalledWith('{{title}}', 'Test Title');
      expect(mockFile.setSharing).toHaveBeenCalledWith('ANYONE_WITH_LINK', 'VIEW');
      expect(UrlFetchApp.fetch).not.toHaveBeenCalled();
      // The copy must survive until the caller fetches the URL.
      expect(mockFile.setTrashed).not.toHaveBeenCalled();
      expect(ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ url: 'https://docs.google.com/presentation/d/mock-temp-id/export/png' })
      );
    });

    it('format=url trashes copies older than the retention window only', () => {
      const oldFile = {
        isTrashed: vi.fn().mockReturnValue(false),
        getDateCreated: vi.fn().mockReturnValue(new Date(Date.now() - 25 * 60 * 60 * 1000)),
        setTrashed: vi.fn(),
      };
      const recentFile = {
        isTrashed: vi.fn().mockReturnValue(false),
        getDateCreated: vi.fn().mockReturnValue(new Date()),
        setTrashed: vi.fn(),
      };
      const files = [oldFile, recentFile];
      DriveApp.getFilesByName.mockReturnValue({
        hasNext: () => files.length > 0,
        next: () => files.shift(),
      });

      Code.doGet({ parameter: { t: 'Test Title', format: 'url' } });

      expect(DriveApp.getFilesByName).toHaveBeenCalledWith('temp_ogp_url');
      expect(oldFile.setTrashed).toHaveBeenCalledWith(true);
      expect(recentFile.setTrashed).not.toHaveBeenCalled();
    });

    it('format=url trashes the copy when sharing fails', () => {
      mockFile.setSharing.mockImplementation(() => {
        throw new Error('sharing failed');
      });

      Code.doGet({ parameter: { t: 'Test Title', format: 'url' } });

      expect(mockFile.setTrashed).toHaveBeenCalledWith(true);
      expect(ContentService.createTextOutput).toHaveBeenCalledWith(
        expect.stringContaining('sharing failed')
      );
    });

    it('format=url still renders when the cleanup sweep fails', () => {
      DriveApp.getFilesByName.mockImplementation(() => {
        throw new Error('drive hiccup');
      });

      Code.doGet({ parameter: { t: 'Test Title', format: 'url' } });

      expect(ContentService.createTextOutput).toHaveBeenCalledWith(
        JSON.stringify({ url: 'https://docs.google.com/presentation/d/mock-temp-id/export/png' })
      );
    });

    it('should replace newlines with spaces and truncate long titles', () => {
      const longTitleWithNewlines = 'This is a very long title\nthat contains newlines and should be truncated because it exceeds sixty six weighted characters limit definitely.';
      const e = {
        parameter: {
          t: longTitleWithNewlines
        }
      };

      Code.doGet(e);

      // "This is a very long title that contains newlines and should be t" is 64 chars
      // "This is a very long title that contains newlines and should be tr" is 65 chars
      // "This is a very long title that contains newlines and should be tru" is 66 chars
      const expectedTitle = 'This is a very long title that contains newlines and should be tru';
      expect(mockSlide.replaceAllText).toHaveBeenCalledWith('{{title}}', expectedTitle);
    });
  });
});
