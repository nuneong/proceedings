import OpenAI from "openai";
import { NextResponse } from "next/server";
import Busboy from "busboy";
import { createWriteStream, createReadStream, promises as fs } from "fs";
import path from "path";
import os from "os";
import { Readable } from "stream";
import { spawn } from "child_process";

export const runtime = "nodejs";

const OPENAI_MAX_BYTES = 25 * 1024 * 1024; // 25MB
const CHUNK_DURATION_SEC = 600; // 10분 단위로 분할

const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

function getExt(name: string): string {
  const ext = path.extname(name).toLowerCase();
  return ext || ".mp3";
}

function streamToTempFile(
  stream: NodeJS.ReadableStream,
  filename: string,
): Promise<string> {
  const dir = os.tmpdir();
  const filepath = path.join(
    dir,
    `upload_${Date.now()}_${path.basename(filename)}`,
  );
  const write = createWriteStream(filepath);
  return new Promise((resolve, reject) => {
    stream.pipe(write);
    stream.on("error", reject);
    write.on("finish", () => resolve(filepath));
    write.on("error", reject);
  });
}

function parseMultipartToFile(
  req: Request,
): Promise<{ filepath: string; filename: string }> {
  const contentType = req.headers.get("content-type") || "";
  if (!contentType.includes("multipart/form-data")) {
    return Promise.reject(
      new Error("Content-Type must be multipart/form-data"),
    );
  }

  const body = req.body;
  if (!body) return Promise.reject(new Error("No body"));

  const nodeStream = Readable.fromWeb(
    body as import("stream/web").ReadableStream,
  );
  const bb = Busboy({ headers: { "content-type": contentType } });

  return new Promise((resolve, reject) => {
    bb.on("file", (fieldname, fileStream, info) => {
      const filename = info.filename || "audio.mp3";
      streamToTempFile(fileStream, filename)
        .then((filepath) => resolve({ filepath, filename }))
        .catch(reject);
    });
    bb.on("error", reject);
    nodeStream.pipe(bb);
  });
}

function runFfmpegSegment(
  inputPath: string,
  outDir: string,
  ext: string,
): Promise<string[]> {
  const pattern = path.join(outDir, `chunk_%03d${ext}`);
  return new Promise((resolve, reject) => {
    const proc = spawn(
      "ffmpeg",
      [
        "-i",
        inputPath,
        "-f",
        "segment",
        "-segment_time",
        String(CHUNK_DURATION_SEC),
        "-c",
        "copy",
        "-reset_timestamps",
        "1",
        "-y",
        pattern,
      ],
      { stdio: "pipe" },
    );
    const stderr: Buffer[] = [];
    proc.stderr?.on("data", (d) => stderr.push(d));
    proc.on("close", (code) => {
      if (code !== 0) {
        reject(
          new Error(
            `ffmpeg exited ${code}: ${Buffer.concat(stderr).toString("utf8").slice(-500)}`,
          ),
        );
        return;
      }
      fs.readdir(outDir)
        .then((names) => {
          const chunks = names
            .filter((n) => n.startsWith("chunk_") && n.endsWith(ext))
            .sort()
            .map((n) => path.join(outDir, n));
          resolve(chunks);
        })
        .catch(reject);
    });
    proc.on("error", (e) => reject(e));
  });
}

async function transcribeFile(
  filepath: string,
  filename: string,
): Promise<{
  text: string;
  segments?: Array<{ start: number; end: number; text: string }>;
}> {
  const buf = await fs.readFile(filepath);
  const ext = getExt(filename);
  const name = path.basename(filename) || `audio${ext}`;
  const mime =
    ext === ".mp3"
      ? "audio/mpeg"
      : ext === ".m4a" || ext === ".mp4"
        ? "audio/mp4"
        : ext === ".wav"
          ? "audio/wav"
          : "audio/mpeg";
  const file = new File([buf], name, { type: mime });

  const result = await client.audio.transcriptions.create({
    file,
    model: "gpt-4o-mini-transcribe",
    language: "ko",
    response_format: "verbose_json",
  });

  const typed = result as {
    text?: string;
    segments?: Array<{ start: number; end: number; text: string }>;
  };
  return {
    text: typed.text ?? "",
    segments: typed.segments,
  };
}

export async function POST(req: Request) {
  let uploadPath: string | null = null;
  let chunkDir: string | null = null;

  try {
    if (!process.env.OPENAI_API_KEY) {
      return NextResponse.json(
        { error: "OPENAI_API_KEY missing" },
        { status: 500 },
      );
    }

    const { filepath, filename } = await parseMultipartToFile(req);
    uploadPath = filepath;

    const stat = await fs.stat(filepath);
    const size = stat.size;
    const ext = getExt(filename);

    if (size <= OPENAI_MAX_BYTES) {
      const result = await transcribeFile(filepath, filename);
      await fs.unlink(filepath).catch(() => {});
      return NextResponse.json({
        text: result.text,
        segments: result.segments,
      });
    }

    // 25MB 초과: FFmpeg로 분할 후 청크별 전사
    chunkDir = path.join(os.tmpdir(), `chunks_${Date.now()}`);
    await fs.mkdir(chunkDir, { recursive: true });

    const chunkPaths = await runFfmpegSegment(filepath, chunkDir, ext);
    if (chunkPaths.length === 0) {
      throw new Error(
        "FFmpeg로 분할된 청크가 없습니다. FFmpeg가 설치되어 있는지 확인하세요.",
      );
    }

    const results: Array<{
      text: string;
      segments?: Array<{ start: number; end: number; text: string }>;
    }> = [];
    for (let i = 0; i < chunkPaths.length; i++) {
      const chunkPath = chunkPaths[i];
      const name = path.basename(chunkPath);
      const res = await transcribeFile(chunkPath, name);
      results.push(res);
    }

    // 병합: 10분 단위로 잘렸으므로 청크 인덱스 × 600초를 오프셋으로 적용
    const mergedSegments: Array<{ start: number; end: number; text: string }> =
      [];
    const mergedTexts: string[] = [];

    for (let i = 0; i < results.length; i++) {
      const r = results[i];
      const offset = i * CHUNK_DURATION_SEC;
      mergedTexts.push(r.text);
      if (r.segments) {
        for (const s of r.segments) {
          mergedSegments.push({
            start: s.start + offset,
            end: s.end + offset,
            text: s.text,
          });
        }
      }
    }

    // 정리
    await fs.unlink(filepath).catch(() => {});
    for (const p of chunkPaths) await fs.unlink(p).catch(() => {});
    if (chunkDir) await fs.rmdir(chunkDir).catch(() => {});

    return NextResponse.json({
      text: mergedTexts.join("\n").trim(),
      segments: mergedSegments.length ? mergedSegments : undefined,
    });
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "transcribe failed";
    if (uploadPath) await fs.unlink(uploadPath).catch(() => {});
    if (chunkDir) await fs.rm(chunkDir, { recursive: true }).catch(() => {});

    const isFfmpeg = /ffmpeg|ENOENT/i.test(msg);
    return NextResponse.json(
      {
        error: isFfmpeg
          ? "대용량 파일은 FFmpeg로 분할합니다. PC에 FFmpeg를 설치한 뒤 다시 시도하세요. (https://ffmpeg.org)"
          : msg,
      },
      { status: 500 },
    );
  }
}
