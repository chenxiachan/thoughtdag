declare module 'virtual:thoughtdag-assets' {
  export const BUNDLED_ASSETS: Record<string, { mime: string; data: string }>;
}

declare module 'pdfjs-dist/legacy/build/pdf.worker.mjs' {
  export const WorkerMessageHandler: unknown;
}

