"use client";
import { useState } from "react";

export default function Home() {
  const [file, setFile] = useState<File | null>(null);
  const [model, setModel] = useState("gpt-4o-mini-transcribe");
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    if (!file) return alert("파일을 선택하세요");
    setLoading(true);
    setData(null);
    setError(null);

    const form = new FormData();
    form.append("file", file);
    form.append("model", model);
    form.append("format", "verbose_json");

    try {
      const res = await fetch("/api/transcribe", {
        method: "POST",
        body: form,
      });
      const json = await res.json();

      if (!res.ok) {
        setError(json?.error ?? "변환에 실패했습니다.");
        return;
      }
      setData(json);
    } catch (e: any) {
      setError(e?.message ?? "네트워크 오류가 발생했습니다.");
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className="p-10 space-y-4">
      <h1 className="text-2xl font-bold">파일 → 자막 생성(STT)</h1>

      <input
        type="file"
        accept="audio/*,video/*"
        onChange={(e) => setFile(e.target.files?.[0] ?? null)}
      />

      <div className="space-x-2">
        <label>모델: </label>
        <select
          value={model}
          onChange={(e) => setModel(e.target.value)}
          className="border p-1"
        >
          <option value="gpt-4o-mini-transcribe">gpt-4o-mini-transcribe</option>
          <option value="gpt-4o-transcribe">gpt-4o-transcribe</option>
          <option value="whisper-1">whisper-1</option>
        </select>
      </div>

      <button
        onClick={run}
        disabled={loading}
        className="px-4 py-2 rounded bg-blue-600 text-white disabled:opacity-60"
      >
        {loading ? "생성 중..." : "자막 생성"}
      </button>

      {/* 결과 영역: 항상 표시 → 완료된 자막은 여기 아래에 나옵니다 */}
      <section className="space-y-2 border rounded-lg p-4 bg-gray-50 min-h-[120px]">
        <h2 className="text-xl font-semibold">결과 (완료된 자막)</h2>
        {loading && (
          <p className="text-gray-500">
            변환 중입니다. 잠시만 기다려 주세요...
          </p>
        )}
        {error && <p className="text-red-600 font-medium">{error}</p>}
        {!loading && data?.text !== undefined && (
          <>
            <textarea
              className="w-full h-64 border p-2 rounded bg-white"
              value={data.text}
              readOnly
              placeholder="자막이 여기에 표시됩니다."
            />
            {data?.segments && (
              <details className="border p-3 rounded bg-white mt-2">
                <summary>segments(타임스탬프) 보기</summary>
                <pre className="overflow-auto text-sm">
                  {JSON.stringify(data.segments, null, 2)}
                </pre>
              </details>
            )}
          </>
        )}
        {!loading && !error && !data && (
          <p className="text-gray-400">
            자막 생성을 누르면 완료된 자막이 이 영역에 표시됩니다.
          </p>
        )}
      </section>
    </main>
  );
}
