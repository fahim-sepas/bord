import {
  GetObjectCommand,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from "@aws-sdk/client-s3"
import type { BlobStore } from "@vercel/board/backend-postgres"
import type { Config } from "../config.ts"

/**
 * Board attachments in S3 / MinIO.
 *
 * Only `put` and `get`: that caps attachments at board's 4 MB request limit.
 * Board's direct uploads (`uploadUrl` + `head`, up to 100 MB) need a URL that
 * refuses more than `maxBytes` and refuses to overwrite; a presigned PUT
 * can't enforce a size cap, so that needs a presigned POST policy. Later.
 */
export function s3BlobStore(s3: Config["s3"]): BlobStore {
  const client = new S3Client({
    region: s3.region,
    ...(s3.endpoint ? { endpoint: s3.endpoint } : {}),
    forcePathStyle: s3.forcePathStyle,
    ...(s3.accessKeyId && s3.secretAccessKey
      ? { credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey } }
      : {}),
  })
  const Bucket = s3.bucket

  return {
    async put(key, data, contentType) {
      await client.send(new PutObjectCommand({ Bucket, Key: key, Body: data, ContentType: contentType }))
    },
    async get(key) {
      try {
        const out = await client.send(new GetObjectCommand({ Bucket, Key: key }))
        if (!out.Body) return null
        return {
          data: out.Body.transformToWebStream() as ReadableStream<Uint8Array>,
          contentType: out.ContentType ?? "application/octet-stream",
        }
      } catch (error) {
        if (error instanceof NoSuchKey) return null
        if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 404) return null
        throw error
      }
    },
  }
}
