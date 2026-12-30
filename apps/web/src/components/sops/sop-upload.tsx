"use client";

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type DragEvent,
} from "react";
import {
  AlertTriangle,
  CheckCircle2,
  FileText,
  Loader2,
  Upload,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { errorMessage, isAbortError } from "@/lib/api";
import { formatBytes } from "@/lib/format";
import { gateway } from "@/lib/gateway";
import { MAX_UPLOAD_MB } from "@/lib/schemas";
import { titleFromFilename, validateSopFile } from "@/lib/sops";
import type { RagIngestResponse } from "@/lib/types";
import { cn } from "@/lib/utils";

export interface SopUploadProps {
  canUpload: boolean;
  onUploaded: (result: RagIngestResponse, title: string) => void;
}

type UploadNotice =
  | { kind: "success"; message: string }
  | { kind: "error"; message: string };

/** PDF dropzone for the SOP library. One file per upload, 12 MB cap. */
export function SopUpload({ canUpload, onUploaded }: SopUploadProps) {
  const inputId = useId();
  const titleId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const dragDepth = useRef(0);

  const [title, setTitle] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [notice, setNotice] = useState<UploadNotice | null>(null);

  useEffect(() => {
    return () => abortRef.current?.abort();
  }, []);

  const acceptFile = useCallback((next: File | null) => {
    setNotice(null);
    if (!next) {
      setFile(null);
      setFileError(null);
      return;
    }
    const problem = validateSopFile(next);
    if (problem) {
      setFile(null);
      setFileError(problem);
      setNotice({ kind: "error", message: problem });
      return;
    }
    setFile(next);
    setFileError(null);
    setTitle((current) => (current.trim() ? current : titleFromFilename(next.name)));
  }, []);

  const clearFile = useCallback(() => {
    setFile(null);
    setFileError(null);
    if (fileInputRef.current) fileInputRef.current.value = "";
  }, []);

  const onDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepth.current = 0;
    setDragOver(false);
    if (!canUpload || uploading) return;
    const dropped = event.dataTransfer.files?.[0] ?? null;
    acceptFile(dropped);
  };

  const onDragEnter = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!canUpload || uploading) return;
    dragDepth.current += 1;
    setDragOver(true);
  };

  const onDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    dragDepth.current = Math.max(0, dragDepth.current - 1);
    if (dragDepth.current === 0) setDragOver(false);
  };

  const submit = async () => {
    if (!file || uploading || !canUpload) return;
    const problem = validateSopFile(file);
    if (problem) {
      setFileError(problem);
      setNotice({ kind: "error", message: problem });
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setUploading(true);
    setNotice(null);
    const cleanTitle = title.trim().slice(0, 200);
    try {
      const result = await gateway.uploadSop(
        { title: cleanTitle, file },
        controller.signal,
      );
      if (controller.signal.aborted) return;
      const displayTitle = cleanTitle || titleFromFilename(file.name);
      setNotice({
        kind: "success",
        message: result.deduplicated
          ? `"${displayTitle}" already existed; returned the existing document with ${result.chunks_created} new chunks checked.`
          : `"${displayTitle}" indexed into ${result.chunks_created} chunks.`,
      });
      setFile(null);
      setTitle("");
      if (fileInputRef.current) fileInputRef.current.value = "";
      onUploaded(result, displayTitle);
    } catch (error) {
      if (isAbortError(error)) return;
      setNotice({ kind: "error", message: errorMessage(error) });
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setUploading(false);
    }
  };

  const disabled = !canUpload || uploading;

  return (
    <section
      aria-label="Upload SOP"
      className="flex min-w-0 flex-col rounded-[4px] border border-hairline bg-surface"
    >
      <header className="flex items-center gap-2 border-b border-hairline px-3.5 py-2.5">
        <Upload className="size-3.5 text-ink-muted" strokeWidth={1.5} aria-hidden="true" />
        <h2 className="text-[13px] font-semibold text-ink">Upload SOP</h2>
        <span className="ml-auto font-mono-data text-[10px] text-ink-faint tabular-nums">
          PDF · {MAX_UPLOAD_MB} MB max
        </span>
      </header>

      <div className="space-y-3 px-3.5 py-3.5">
        {!canUpload ? (
          <p className="rounded-[2px] border border-hairline bg-surface-sunken px-2.5 py-2 text-[12px] leading-relaxed text-ink-muted">
            Operator or admin role is required to upload SOPs. You can still inspect the library
            and run retrieval comparisons.
          </p>
        ) : null}

        <div className="space-y-1.5">
          <Label htmlFor={titleId} className="text-[12px] text-ink-muted">
            Document title
          </Label>
          <Input
            id={titleId}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
            disabled={disabled}
            maxLength={200}
            placeholder="Defaults to the file name"
            className="text-[13px]"
          />
        </div>

        <div>
          <div
            onDragEnter={onDragEnter}
            onDragOver={(event) => {
              event.preventDefault();
              if (canUpload && !uploading) event.dataTransfer.dropEffect = "copy";
            }}
            onDragLeave={onDragLeave}
            onDrop={onDrop}
            className={cn(
              "flex flex-col items-center justify-center rounded-[4px] border border-dashed px-4 py-5 text-center transition-colors duration-120",
              dragOver && canUpload
                ? "border-warning bg-warning/[0.06]"
                : "border-hairline-strong bg-surface-sunken",
              (!canUpload || uploading) && "opacity-60",
            )}
          >
            <input
              ref={fileInputRef}
              id={inputId}
              type="file"
              accept="application/pdf,.pdf"
              className="sr-only"
              disabled={disabled}
              onChange={(event) => {
                acceptFile(event.target.files?.[0] ?? null);
                event.target.value = "";
              }}
            />
            <FileText
              className="size-5 text-ink-faint"
              strokeWidth={1.5}
              aria-hidden="true"
            />
            <p className="mt-2 text-[12px] leading-relaxed text-ink-muted">
              {dragOver && canUpload
                ? "Drop the PDF to select it."
                : "Drop a PDF here, or choose one from disk."}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="mt-2.5"
              disabled={disabled}
              onClick={() => fileInputRef.current?.click()}
            >
              Choose PDF
            </Button>
          </div>

          {file ? (
            <div className="mt-2 flex items-center gap-2 rounded-[2px] border border-hairline bg-surface-sunken px-2.5 py-2">
              <FileText className="size-3.5 shrink-0 text-nominal" strokeWidth={1.5} aria-hidden="true" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-[12px] text-ink" title={file.name}>
                  {file.name}
                </p>
                <p className="font-mono-data text-[10px] text-ink-muted tabular-nums">
                  {formatBytes(file.size)}
                </p>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Remove selected file"
                disabled={uploading}
                onClick={clearFile}
                className="text-ink-muted"
              >
                <X className="size-3" strokeWidth={1.5} aria-hidden="true" />
              </Button>
            </div>
          ) : null}

          {fileError ? (
            <p role="alert" className="mt-1.5 text-[11px] leading-snug text-critical-ink">
              {fileError}
            </p>
          ) : null}
        </div>

        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void submit()}
            disabled={!file || disabled}
          >
            {uploading ? (
              <Loader2 className="size-3.5 animate-spin" strokeWidth={1.5} aria-hidden="true" />
            ) : (
              <Upload className="size-3.5" strokeWidth={1.5} aria-hidden="true" />
            )}
            {uploading ? "Uploading and indexing…" : "Upload and index"}
          </Button>
          {uploading ? (
            <span className="text-[11px] text-ink-muted">Chunking and embedding on CPU…</span>
          ) : null}
        </div>

        <div aria-live="polite" role="status">
          {notice ? (
            <p
              className={cn(
                "flex items-start gap-1.5 rounded-[2px] border px-2.5 py-2 text-[12px] leading-relaxed",
                notice.kind === "success"
                  ? "border-nominal/35 bg-nominal/[0.06] text-nominal"
                  : "border-critical/40 bg-critical/10 text-critical-ink",
              )}
            >
              {notice.kind === "success" ? (
                <CheckCircle2 className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              ) : (
                <AlertTriangle className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
              )}
              <span>{notice.message}</span>
            </p>
          ) : null}
        </div>
      </div>
    </section>
  );
}
