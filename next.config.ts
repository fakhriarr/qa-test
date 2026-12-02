import type { NextConfig } from "next";
const config: NextConfig = {
  poweredByHeader: false,
  // PDF.js loads its worker module relative to the installed entry point at runtime.
  serverExternalPackages: ["pdfjs-dist"],
  outputFileTracingIncludes: {
    "/api/v1/generator/workbooks": ["./node_modules/pdfjs-dist/legacy/build/pdf.worker.mjs"],
  },
};
export default config;
