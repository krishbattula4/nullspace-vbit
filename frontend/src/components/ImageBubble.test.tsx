// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { StrictMode } from "react";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildMediaPayload,
  encryptMedia,
  type MediaPayload,
} from "../crypto/media";
import { clearMediaCache, setCachedMediaBlob } from "../lib/mediaCache";
import { ImageBubble } from "./ImageBubble";

const TINY_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

describe("ImageBubble", () => {
  let createUrlSpy: ReturnType<typeof vi.spyOn>;
  let revokeUrlSpy: ReturnType<typeof vi.spyOn>;
  let urlCounter = 0;

  beforeEach(() => {
    clearMediaCache();
    urlCounter = 0;
    createUrlSpy = vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:mock-${++urlCounter}`);
    revokeUrlSpy = vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        cb: IntersectionObserverCallback;
        constructor(cb: IntersectionObserverCallback) {
          this.cb = cb;
        }
        observe() {
          this.cb([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
        }
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    cleanup();
    clearMediaCache();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function makeRealPayload(id: string): Promise<{ payload: MediaPayload; ciphertext: Uint8Array }> {
    const enc = await encryptMedia(TINY_PNG, "image/png");
    return { payload: buildMediaPayload(enc, id), ciphertext: enc.ciphertext };
  }

  it("loads cached sender photo immediately with zero GET /media requests and revokes URL on unmount (StrictMode)", async () => {
    const mediaId = "00000000-0000-4000-8000-000000000010";
    const { payload } = await makeRealPayload(mediaId);
    setCachedMediaBlob(mediaId, new Blob([TINY_PNG], { type: "image/png" }));
    const authFetch = vi.fn();

    const { unmount } = render(
      <StrictMode>
        <ImageBubble mediaPayload={payload} altText="Your photo, 14:05" authFetch={authFetch} />
      </StrictMode>,
    );

    const img = await screen.findByAltText("Your photo, 14:05");
    expect(img).toBeInTheDocument();
    expect(authFetch).not.toHaveBeenCalled();

    unmount();
    expect(revokeUrlSpy.mock.calls.length).toBeGreaterThanOrEqual(createUrlSpy.mock.calls.length - 0);
  });

  it("shows exact messages for 404 (no retry), 403 (no retry), integrity failure (no retry), and 500 (retry)", async () => {
    const p404 = (await makeRealPayload("00000000-0000-4000-8000-000000000011")).payload;
    const { unmount: u1 } = render(
      <ImageBubble
        mediaPayload={p404}
        altText="Photo 404"
        authFetch={async () => new Response(null, { status: 404 })}
      />,
    );
    expect(await screen.findByText("Image no longer available")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    u1();

    const p403 = (await makeRealPayload("00000000-0000-4000-8000-000000000012")).payload;
    const { unmount: u2 } = render(
      <ImageBubble
        mediaPayload={p403}
        altText="Photo 403"
        authFetch={async () => new Response(null, { status: 403 })}
      />,
    );
    expect(await screen.findByText("Couldn't load image")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    u2();

    const { payload: pBad, ciphertext } = await makeRealPayload("00000000-0000-4000-8000-000000000013");
    const tampered = new Uint8Array(ciphertext);
    tampered[0] ^= 0xff;
    const { unmount: u3 } = render(
      <ImageBubble
        mediaPayload={pBad}
        altText="Photo tampered"
        authFetch={async () =>
          new Response(tampered, {
            status: 200,
            headers: { "Content-Length": String(tampered.byteLength) },
          })
        }
      />,
    );
    expect(await screen.findByText("Image failed its integrity check")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    u3();

    const { payload: p500, ciphertext: goodCt } = await makeRealPayload("00000000-0000-4000-8000-000000000014");
    let calls = 0;
    render(
      <ImageBubble
        mediaPayload={p500}
        altText="Photo retry"
        authFetch={async () => {
          calls += 1;
          if (calls === 1) return new Response(null, { status: 500 });
          return new Response(goodCt, {
            status: 200,
            headers: { "Content-Length": String(goodCt.byteLength) },
          });
        }}
      />,
    );
    expect(await screen.findByText("Couldn't load image")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByAltText("Photo retry")).toBeInTheDocument();
    expect(calls).toBe(2);
  });

  it("handles unreadable browser image error cleanly and closes lightbox on delete", async () => {
    const mediaId = "00000000-0000-4000-8000-000000000015";
    const { payload } = await makeRealPayload(mediaId);
    setCachedMediaBlob(mediaId, new Blob([TINY_PNG], { type: "image/png" }));

    const { rerender } = render(
      <ImageBubble mediaPayload={payload} altText="Photo from Ann, 14:05" authFetch={vi.fn()} />,
    );
    const openBtn = await screen.findByRole("button", { name: /Open photo: Photo from Ann, 14:05/ });
    fireEvent.click(openBtn);
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    rerender(
      <ImageBubble
        mediaPayload={payload}
        altText="Photo from Ann, 14:05"
        authFetch={vi.fn()}
        isDeleted
      />,
    );
    await waitFor(() => {
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    });

    // Broken image draw shows clear error message (never broken <img> icon)
    setCachedMediaBlob(mediaId, new Blob([TINY_PNG], { type: "image/png" }));
    render(
      <ImageBubble
        mediaPayload={payload}
        altText="Broken image"
        authFetch={vi.fn()}
      />,
    );
    const img = await screen.findByAltText("Broken image");
    fireEvent.error(img);
    expect(await screen.findByText("This image can't be displayed")).toBeInTheDocument();
  });

  it("keeps the same img src, open lightbox, and failed state when mediaPayload/callbacks get new references for the same media_id", async () => {
    const mediaId = "00000000-0000-4000-8000-000000000021";
    const { payload, ciphertext } = await makeRealPayload(mediaId);
    let fetchCalls = 0;
    const fetch1 = vi.fn(async () => {
      fetchCalls += 1;
      return new Response(ciphertext, {
        status: 200,
        headers: { "Content-Length": String(ciphertext.byteLength) },
      });
    });

    const { rerender, unmount } = render(
      <ImageBubble
        mediaPayload={payload}
        altText="Ann photo"
        authFetch={fetch1}
        isMessageStillLive={() => true}
      />,
    );
    const img = (await screen.findByAltText("Ann photo")) as HTMLImageElement;
    const initialSrc = img.src;
    expect(fetchCalls).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: /Open photo: Ann photo/ }));
    const dialog = screen.getByRole("dialog");

    // Simulate hydrateTimeline creating new mediaPayload + new callbacks for the same media_id.
    const fetch2 = vi.fn(async () => {
      fetchCalls += 1;
      return new Response(ciphertext, { status: 200 });
    });
    rerender(
      <ImageBubble
        mediaPayload={{ ...payload }}
        altText="Ann photo"
        authFetch={fetch2}
        isMessageStillLive={() => true}
      />,
    );

    const imgAfter = document.querySelector(".image-bubble-img") as HTMLImageElement;
    const lightboxImg = document.querySelector(".lightbox-image") as HTMLImageElement;
    expect(imgAfter.src).toBe(initialSrc);
    expect(lightboxImg.src).toBe(initialSrc);
    expect(fetchCalls).toBe(1);
    expect(fetch2).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBe(dialog);
    unmount();

    // Failed 404 image must NOT be re-requested on unrelated hydrate rerenders.
    const failId = "00000000-0000-4000-8000-000000000022";
    const { payload: p404 } = await makeRealPayload(failId);
    let failCalls = 0;
    const failFetch = vi.fn(async () => {
      failCalls += 1;
      return new Response(null, { status: 404 });
    });
    const r2 = render(
      <ImageBubble
        mediaPayload={p404}
        altText="Expired photo"
        authFetch={failFetch}
        isMessageStillLive={() => true}
      />,
    );
    expect(await screen.findByText("Image no longer available")).toBeInTheDocument();
    expect(failCalls).toBe(1);

    r2.rerender(
      <ImageBubble
        mediaPayload={{ ...p404 }}
        altText="Expired photo"
        authFetch={vi.fn(async () => {
          failCalls += 1;
          return new Response(null, { status: 404 });
        })}
        isMessageStillLive={() => true}
      />,
    );
    expect(failCalls).toBe(1);
    expect(screen.getByText("Image no longer available")).toBeInTheDocument();
  });

  it("swaps from localPreviewUrl to cached blob synchronously, keeps lightbox open with focus inside, and clears old local preview error", async () => {
    const mediaId = "00000000-0000-4000-8000-000000000023";
    const { payload } = await makeRealPayload(mediaId);
    setCachedMediaBlob(mediaId, new Blob([TINY_PNG], { type: "image/png" }));

    const { rerender, unmount } = render(
      <ImageBubble
        localPreviewUrl="blob:local-preview-1"
        mediaStage="uploading"
        altText="Your photo"
        authFetch={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /Open photo: Your photo/ }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Swap localPreviewUrl -> cached mediaPayload: MUST be synchronous (no placeholder frame) and keep lightbox mounted with focus inside.
    rerender(
      <ImageBubble
        mediaPayload={payload}
        altText="Your photo"
        authFetch={vi.fn()}
        isMessageStillLive={() => true}
      />,
    );

    const swappedImg = document.querySelector(".image-bubble-img") as HTMLImageElement;
    const lightboxImg = document.querySelector(".lightbox-image") as HTMLImageElement;
    expect(swappedImg.src).toMatch(/^blob:mock-/);
    expect(lightboxImg.src).toBe(swappedImg.src);
    expect(screen.getByRole("dialog")).toBe(dialog);
    expect(dialog.contains(document.activeElement)).toBe(true);
    unmount();

    // Error from localPreviewUrl must NOT carry over to the stored photo.
    const mediaId2 = "00000000-0000-4000-8000-000000000024";
    const { payload: payload2 } = await makeRealPayload(mediaId2);
    setCachedMediaBlob(mediaId2, new Blob([TINY_PNG], { type: "image/png" }));

    const r2 = render(
      <ImageBubble
        localPreviewUrl="blob:bad-local"
        mediaStage="uploading"
        altText="Local fail photo"
        authFetch={vi.fn()}
      />,
    );
    fireEvent.error(screen.getByAltText("Local fail photo"));
    expect(await screen.findByText("This image can't be displayed")).toBeInTheDocument();

    r2.rerender(
      <ImageBubble
        mediaPayload={payload2}
        altText="Local fail photo"
        authFetch={vi.fn()}
        isMessageStillLive={() => true}
      />,
    );
    expect((screen.getByAltText("Local fail photo") as HTMLImageElement).src).toMatch(/^blob:mock-/);
    expect(screen.queryByText("This image can't be displayed")).not.toBeInTheDocument();
  });

  it("shows Couldn't load image with Try again on AbortError when message is still live", async () => {
    const mediaId = "00000000-0000-4000-8000-000000000025";
    const { payload } = await makeRealPayload(mediaId);
    const abortErr = new Error("Aborted");
    abortErr.name = "AbortError";

    render(
      <ImageBubble
        mediaPayload={payload}
        altText="Aborted photo"
        authFetch={async () => {
          throw abortErr;
        }}
        isMessageStillLive={() => true}
      />,
    );

    expect(await screen.findByText("Couldn't load image")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });
});
