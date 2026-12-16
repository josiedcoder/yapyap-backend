import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import jpeg from "jpeg-js";
import { logger } from "../logger.js";

// Face finding and matching on this server, with no outside service: the open-source Human
// library (BlazeFace to find faces, FaceMesh for head angle, FaceRes for a face description)
// running on TensorFlow's WebAssembly backend, so it needs no native build. Models load on
// the first check and stay in memory. A check takes about a third of a second per photo.

const ROOT = resolve(import.meta.dirname, "../../node_modules");
const MODELS = resolve(ROOT, "@vladmandic/human/models");
const WASM = resolve(ROOT, "@tensorflow/tfjs-backend-wasm/dist") + "/";

// The library loads models with fetch(), which in Node can't read files: answer file:// here.
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (url.startsWith("file://")) {
    const body = await readFile(new URL(url));
    return new Response(body, { headers: { "content-type": url.endsWith(".json") ? "application/json" : "application/octet-stream" } });
  }
  return realFetch(input, init);
}) as typeof fetch;

type HumanLike = {
  load: () => Promise<void>;
  detect: (input: unknown) => Promise<{ face: FaceResult[] }>;
  match: { similarity: (a: number[], b: number[]) => number };
  tf: { tensor3d: (data: Uint8Array, shape: [number, number, number]) => { dispose: () => void } };
};
type FaceResult = { score: number; boxScore?: number; embedding?: number[]; rotation?: { angle?: { yaw: number; pitch: number; roll: number } } };

let ready: Promise<HumanLike> | null = null;

function human() {
  ready ??= (async () => {
    // The package's exports map hides this build, so load it by path.
    const { Human } = createRequire(import.meta.url)(resolve(ROOT, "@vladmandic/human/dist/human.node-wasm.js")) as { Human: new (config: object) => HumanLike };
    const h = new Human({
      backend: "wasm",
      wasmPath: WASM,
      modelBasePath: pathToFileURL(MODELS).href + "/",
      debug: false,
      cacheSensitivity: 0,
      face: {
        enabled: true,
        detector: { rotation: false, maxDetected: 4, minConfidence: 0.5 },
        mesh: { enabled: true },
        iris: { enabled: false },
        description: { enabled: true },
        emotion: { enabled: false },
        antispoof: { enabled: false },
        liveness: { enabled: false },
        attention: { enabled: false },
      },
      body: { enabled: false },
      hand: { enabled: false },
      object: { enabled: false },
      gesture: { enabled: false },
      segmentation: { enabled: false },
    });
    const started = Date.now();
    await h.load();
    logger.info({ ms: Date.now() - started }, "face models loaded");
    return h;
  })();
  ready.catch(() => (ready = null));
  return ready;
}

export type Face = { embedding: number[]; yaw: number; pitch: number; score: number };

/** The faces in a JPEG, clearest first. Throws "not_jpeg" for anything else. */
export async function facesIn(bytes: Uint8Array): Promise<Face[]> {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) throw new Error("not_jpeg");
  const h = await human();
  const img = jpeg.decode(bytes, { useTArray: true, maxMemoryUsageInMB: 256, maxResolutionInMP: 40 });
  // RGBA → RGB.
  const rgb = new Uint8Array(img.width * img.height * 3);
  for (let i = 0, j = 0; i < img.data.length; i += 4, j += 3) {
    rgb[j] = img.data[i]!;
    rgb[j + 1] = img.data[i + 1]!;
    rgb[j + 2] = img.data[i + 2]!;
  }
  const tensor = h.tf.tensor3d(rgb, [img.height, img.width, 3]);
  try {
    const result = await h.detect(tensor);
    return result.face
      .filter((f) => f.embedding?.length && (f.boxScore ?? f.score) >= 0.5)
      .map((f) => ({ embedding: f.embedding!, yaw: f.rotation?.angle?.yaw ?? 0, pitch: f.rotation?.angle?.pitch ?? 0, score: f.boxScore ?? f.score }))
      .sort((a, b) => b.score - a.score);
  } finally {
    tensor.dispose();
  }
}

/** How alike two faces are, 0 to 1. The same person is usually above 0.8, strangers below 0.5. */
export async function similarity(a: Face, b: Face) {
  return (await human()).match.similarity(a.embedding, b.embedding);
}
