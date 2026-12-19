import { BadRequestException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { S3Client, PutObjectCommand, GetObjectCommand } from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { S3Service } from './s3.service';

jest.mock('@aws-sdk/client-s3', () => {
  const send = jest.fn();
  return {
    S3Client: jest.fn(() => ({ send })),
    PutObjectCommand: jest.fn((input) => ({ input, type: 'PutObjectCommand' })),
    GetObjectCommand: jest.fn((input) => ({ input, type: 'GetObjectCommand' })),
    ListObjectsV2Command: jest.fn((input) => ({ input, type: 'ListObjectsV2Command' })),
    DeleteObjectCommand: jest.fn((input) => ({ input, type: 'DeleteObjectCommand' })),
    HeadObjectCommand: jest.fn((input) => ({ input, type: 'HeadObjectCommand' })),
    CopyObjectCommand: jest.fn((input) => ({ input, type: 'CopyObjectCommand' })),
  };
});

jest.mock('@aws-sdk/s3-request-presigner', () => ({
  getSignedUrl: jest.fn(),
}));

describe('S3Service', () => {
  let service: S3Service;
  let mockSend: jest.Mock;

  beforeEach(() => {
    jest.clearAllMocks();
    const config = {
      get: jest.fn((key: string, defaultValue?: unknown) => {
        const map: Record<string, unknown> = {
          S3_REGION: 'us-east-1',
          S3_ACCESS_KEY_ID: 'test-key',
          S3_SECRET_ACCESS_KEY: 'test-secret',
          S3_BUCKET: 'test-bucket',
          S3_PRESIGNED_URL_EXPIRY: 3600,
        };
        return key in map ? map[key] : defaultValue;
      }),
    } as unknown as ConfigService;

    service = new S3Service(config);
    const clientInstance = (S3Client as unknown as jest.Mock).mock.results[0].value;
    mockSend = clientInstance.send;
    mockSend.mockResolvedValue({});
    (getSignedUrl as jest.Mock).mockResolvedValue('https://signed.example.com/url');
  });

  it('uploads a file and returns its key', async () => {
    const key = await service.uploadFile('proofs/a.pdf', Buffer.from('pdf'), 'application/pdf');
    expect(key).toBe('proofs/a.pdf');
    expect(PutObjectCommand).toHaveBeenCalledWith({
      Bucket: 'test-bucket',
      Key: 'proofs/a.pdf',
      Body: Buffer.from('pdf'),
      ContentType: 'application/pdf',
    });
    expect(mockSend).toHaveBeenCalledTimes(1);
  });

  it('generates a presigned GET URL with default expiry', async () => {
    const url = await service.getPresignedUrl('proofs/a.pdf');
    expect(url).toBe('https://signed.example.com/url');
    expect(GetObjectCommand).toHaveBeenCalledWith({
      Bucket: 'test-bucket',
      Key: 'proofs/a.pdf',
    });
    expect(getSignedUrl).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      expiresIn: 3600,
    });
  });

  it('generates a presigned PUT URL with custom expiry', async () => {
    const url = await service.getPresignedUploadUrl('proofs/b.pdf', 'application/pdf', 900);
    expect(url).toBe('https://signed.example.com/url');
    expect(getSignedUrl).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      expiresIn: 900,
    });
  });

  it('allows valid proof upload MIME types and rejects disallowed ones', async () => {
    const url = await service.getPresignedProofUploadUrl('proofs/img.png', 'image/png');
    expect(url).toBe('https://signed.example.com/url');

    await expect(
      service.getPresignedProofUploadUrl('proofs/script.exe', 'application/x-msdownload'),
    ).rejects.toThrow(BadRequestException);
  });

  it('allows valid attachment MIME types and rejects disallowed ones', async () => {
    const url = await service.getPresignedAttachmentUploadUrl('jd/doc.pdf', 'application/pdf');
    expect(url).toBe('https://signed.example.com/url');

    await expect(
      service.getPresignedAttachmentUploadUrl('jd/img.png', 'image/png'),
    ).rejects.toThrow(BadRequestException);
  });
});
