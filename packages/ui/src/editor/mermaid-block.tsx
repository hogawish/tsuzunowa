import { useEffect, useState, type ReactNode } from 'react';
import { useInView } from 'react-intersection-observer';

import { cn } from '@colanode/ui/lib/utils';

const modes = [
  { value: 'preview', label: 'Preview' },
  { value: 'code', label: 'Code' },
  { value: 'split', label: 'Split' },
] as const;
type ViewMode = (typeof modes)[number]['value'];
type Preview = { source: string; url: string | null };

export const MermaidBlock = ({
  source,
  children,
}: {
  source: string;
  children: ReactNode;
}) => {
  const [mode, setMode] = useState<ViewMode>('preview');
  const [preview, setPreview] = useState<Preview>();
  const { ref, inView } = useInView({
    triggerOnce: true,
    fallbackInView: true,
  });
  const showPreview = mode !== 'code' && !!source.trim();
  const renderedSource = preview?.source;
  const previewUrl = preview?.url;
  const failed =
    showPreview && renderedSource === source && previewUrl === null;

  useEffect(() => {
    if (!inView || !showPreview || renderedSource === source) return;

    let worker: Worker | undefined;
    let stopAfter: number | undefined;
    let settled = false;
    const finish = (svg?: string) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(stopAfter);
      worker?.terminate();
      const url = svg
        ? URL.createObjectURL(new Blob([svg], { type: 'image/svg+xml' }))
        : null;
      setPreview({ source, url });
    };
    const startAfter = window.setTimeout(() => {
      try {
        worker = new Worker(new URL('./mermaid.worker.ts', import.meta.url), {
          type: 'module',
        });
        worker.onmessage = ({ data }: MessageEvent<string | null>) =>
          finish(data ?? undefined);
        worker.onerror = () => finish();
        stopAfter = window.setTimeout(() => finish(), 5000);
        worker.postMessage(source);
      } catch {
        finish();
      }
    }, 180);

    return () => {
      settled = true;
      window.clearTimeout(startAfter);
      window.clearTimeout(stopAfter);
      worker?.terminate();
    };
  }, [source, showPreview, inView, renderedSource]);

  // Keep the last successful image visible while the next edit is rendered.
  useEffect(() => {
    return () => {
      if (previewUrl) URL.revokeObjectURL(previewUrl);
    };
  }, [previewUrl]);

  return (
    <div ref={ref} className="@container">
      <div
        className="my-2 flex flex-wrap items-center gap-2"
        contentEditable={false}
      >
        <div
          role="group"
          aria-label="Mermaid view"
          className="inline-flex gap-0.5 rounded-md border p-0.5 font-sans"
        >
          {modes.map(({ value, label }) => (
            <button
              key={value}
              type="button"
              className="rounded-sm px-2.5 py-1 text-xs text-muted-foreground hover:text-foreground focus-visible:outline aria-pressed:bg-background aria-pressed:text-foreground"
              aria-pressed={mode === value}
              onClick={() => {
                setMode(value);
                if (previewUrl === null) setPreview(undefined);
              }}
            >
              {label}
            </button>
          ))}
        </div>
        {failed && (
          <span className="text-xs text-muted-foreground" role="status">
            Could not render the Mermaid diagram.
          </span>
        )}
      </div>
      <div
        className={cn(
          'grid gap-3',
          mode === 'split' && showPreview && !failed && '@2xl:grid-cols-2'
        )}
      >
        <div
          className="min-w-0 overflow-x-auto"
          hidden={mode === 'preview' && showPreview && !failed}
        >
          {children}
        </div>
        {showPreview && !failed && (
          <div className="min-w-0" contentEditable={false}>
            {previewUrl ? (
              <img
                src={previewUrl}
                alt="Mermaid diagram"
                className="max-h-[70vh] max-w-full bg-white object-contain"
                onError={() =>
                  setPreview((current) =>
                    current?.url === previewUrl
                      ? { ...current, url: null }
                      : current
                  )
                }
              />
            ) : (
              <div className="min-h-12 px-2 py-3 text-xs text-muted-foreground">
                Rendering diagram…
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
