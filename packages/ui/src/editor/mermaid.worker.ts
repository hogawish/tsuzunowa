import mermaid from 'mermaid';

mermaid.initialize({
  startOnLoad: false,
  securityLevel: 'stricter',
  deterministic: true,
  maxTextSize: 50_000,
  maxEdges: 500,
  output: { cssVariables: false },
});

self.onmessage = async ({ data: source }: MessageEvent<string>) => {
  try {
    const { svg } = await mermaid.render('diagram', source);
    self.postMessage(svg);
  } catch {
    self.postMessage(null);
  }
};
