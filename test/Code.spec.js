import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as Code from '../src/Code.js';

describe('Code.js', () => {
  const mockFile = {
    makeCopy: vi.fn().mockReturnThis(),
    getId: vi.fn().mockReturnValue('mock-temp-id'),
    setTrashed: vi.fn(),
  };

  const mockSlide = {
    replaceAllText: vi.fn(),
    getObjectId: vi.fn().mockReturnValue('mock-page-id'),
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
    getContentText: vi.fn().mockReturnValue(JSON.stringify({ contentUrl: 'https://example.com/thumb.png' })),
  };

  const mockOutput = {
    setMimeType: vi.fn().mockReturnThis(),
  };

  beforeEach(() => {
    vi.clearAllMocks();

    vi.stubGlobal('DriveApp', {
      getFileById: vi.fn().mockReturnValue(mockFile),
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

      const expectedUrl = 'https://slides.googleapis.com/v1/presentations/mock-temp-id/pages/mock-page-id/thumbnail?thumbnailProperties.mimeType=PNG&thumbnailProperties.thumbnailSize=LARGE';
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
      expect(subfolder.getFilesByName).toHaveBeenCalledWith('ogp-cache-v2-010203.png');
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

      expect(folder.getFilesByName).toHaveBeenCalledWith('ogp-cache-v2-010203.png');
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
