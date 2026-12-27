import { randomBytes } from "node:crypto";
import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { GenericContainer, type StartedTestContainer, Wait } from "testcontainers";
import type { S3BlobConfig } from "../../src/s3-blob/index.ts";

/** An S3-compatible server, pinned. It enforces request signing and signed-link expiry. */
const IMAGE = "versity/versitygw:v1.11.0";
const PORT = 7070;

export type TestS3Server = {
  /** Settings for one fresh, private bucket on this server. */
  config: S3BlobConfig;
  /** Makes another private bucket on the same server. */
  newBucket(): Promise<S3BlobConfig>;
  stop(): Promise<void>;
};

let counter = 0;

/** Starts a throwaway S3 server with generated credentials. Call `stop()` when done. */
export async function startTestS3(): Promise<TestS3Server> {
  const accessKeyId = `AK${randomBytes(8).toString("hex")}`;
  const secretAccessKey = randomBytes(20).toString("hex");
  const container: StartedTestContainer = await new GenericContainer(IMAGE)
    .withEnvironment({
      ROOT_ACCESS_KEY: accessKeyId,
      ROOT_SECRET_KEY: secretAccessKey,
      VGW_BACKEND: "posix",
      VGW_BACKEND_ARG: "/data",
    })
    .withTmpFs({ "/data": "rw" })
    .withExposedPorts(PORT)
    .withWaitStrategy(Wait.forListeningPorts())
    .withStartupTimeout(120_000)
    .start();
  const endpoint = `http://${container.getHost()}:${container.getMappedPort(PORT)}`;
  const base = {
    endpoint,
    region: "us-east-1",
    accessKeyId,
    secretAccessKey,
    forcePathStyle: true,
  };

  const newBucket = async (): Promise<S3BlobConfig> => {
    counter += 1;
    const bucket = `test-${Date.now().toString(36)}-${counter}`;
    const admin = new S3Client({
      endpoint,
      region: base.region,
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
    });
    try {
      await admin.send(new CreateBucketCommand({ Bucket: bucket }));
    } finally {
      admin.destroy();
    }
    return { ...base, bucket };
  };

  return {
    config: await newBucket(),
    newBucket,
    stop: async () => {
      await container.stop({ timeout: 1_000 });
    },
  };
}
