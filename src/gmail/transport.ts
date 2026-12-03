import { Readable } from "node:stream";
import { SendOutcomeUnknownError } from "../core/errors.js";
import { loadPeer } from "../core/peer.js";
import { type PeerAuthModule, peerAuthClient } from "../core/peer-auth.js";

/** Raw messages above this size go through the media upload endpoint. */
export const UPLOAD_THRESHOLD_BYTES = 5_242_880;

export interface GmailTransport {
  send(p: {
    accessToken: string;
    raw: Buffer;
    threadId: string | null;
    /** Aborted when the core's `requestTimeoutMs` runs out. */
    signal?: AbortSignal;
  }): Promise<{ messageId: string; threadId: string }>;
}

type GmailModule = {
  gmail(opts: { version: "v1"; auth: unknown }): {
    users: {
      messages: {
        send(
          params: Record<string, unknown>,
          options?: { signal?: AbortSignal },
        ): Promise<{
          data: { id?: string | null; threadId?: string | null };
        }>;
      };
    };
  };
};

/**
 * Sends through the Gmail API. Errors are thrown as-is (gaxios errors carry the
 * request config, including the bearer token); `send` classifies them and only
 * ever rethrows sanitized GoogleLibError instances.
 */
export function createGmailApiTransport(): GmailTransport {
  return {
    async send({ accessToken, raw, threadId, signal }) {
      const mod = await loadPeer<
        Partial<GmailModule> & { default?: GmailModule }
      >("@googleapis/gmail");
      const peer = (mod.gmail ? mod : mod.default) as GmailModule &
        PeerAuthModule;
      const { gmail } = peer;
      const auth = peerAuthClient(peer, accessToken);
      const api = gmail({ version: "v1", auth });
      const thread = threadId === null ? {} : { threadId };
      const options = signal ? [{ signal }] : [];
      const { data } =
        raw.length <= UPLOAD_THRESHOLD_BYTES
          ? await api.users.messages.send(
              {
                userId: "me",
                requestBody: { raw: raw.toString("base64url"), ...thread },
              },
              ...options,
            )
          : await api.users.messages.send(
              {
                userId: "me",
                requestBody: { ...thread },
                media: { mimeType: "message/rfc822", body: Readable.from(raw) },
              },
              ...options,
            );
      // Google answered 200: the message was sent, so never report a plain failure (I7).
      if (!data?.id) throw new SendOutcomeUnknownError();
      return {
        messageId: data.id,
        threadId: data.threadId || threadId || data.id,
      };
    },
  };
}
