import type { NextConfig } from "next";
import {existsSync,readFileSync} from "node:fs";
import {join} from "node:path";

// Isolated local checks must not replace an active development server's output.
const distDir=process.env.ALGT_NEXT_DIST_DIR??".next";
if(!/^\.next(?:-[a-z0-9]+)*$/.test(distDir))throw new Error("Use a dedicated Next output directory inside this project.");

// Source archives have no Git metadata. A reproducible public source digest also
// identifies those builds. Runtime containers reuse the stored Next build id.
function diagnosticBuildId(){
  if(!existsSync(join(__dirname,"src"))){
    const stored=readFileSync(join(__dirname,distDir,"BUILD_ID"),"utf8").trim();
    return /^[a-f\d]{64}$/i.test(stored)?stored:"unavailable";
  }
  // The helper is needed only during source builds. Runtime reuses BUILD_ID.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const {collectReleaseInputs} = require("./tooling/release/build-inputs.cjs") as {collectReleaseInputs: (root: string) => {buildId:string}};
  return collectReleaseInputs(__dirname).buildId;
}
const buildId=diagnosticBuildId();

const nextConfig: NextConfig = {
  distDir,
  webpack(config, { webpack }) {
    // ExcelJS streams local workbooks. Its patched unzipper also offers an
    // optional S3 reader. Do not bundle that reader's absent SDK or affect
    // resolution for any real AWS client elsewhere in the application.
    config.plugins.push(new webpack.IgnorePlugin({
      resourceRegExp: /^@aws-sdk\/client-s3$/,
      contextRegExp: /[\\/]node_modules[\\/]unzipper[\\/]lib[\\/]Open$/,
    }));
    return config;
  },
  // Use the same public source identity for diagnostics and Next's navigation
  // version-skew protection. Development HMR does not need deployment reloads.
  env: { NEXT_PUBLIC_ALGT_BUILD_COMMIT: buildId },
  generateBuildId: async()=>buildId,
  deploymentId: process.env.NODE_ENV === "production" ? buildId : undefined,
  async headers() {
    // Production next start uses the built header manifest; its image omits the source tree.
    const { handoffPolicy } = await import("./src/app/api/mobile/dms/shared/handoff.mjs");
    return [{ source: "/:path*", headers: [
      { key: "X-ALGT-Build", value: buildId },
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "X-Frame-Options", value: "SAMEORIGIN" },
      { key: "Content-Security-Policy", value: "base-uri 'self'; object-src 'none'; frame-ancestors 'self'" },
      // Full script/style policy is staged for compatibility evidence; no false XSS-prevention claim.
      { key: "Content-Security-Policy-Report-Only", value: "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' https: wss:; frame-src 'self' blob:" },
      { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
      ...(process.env.NODE_ENV === "production" && process.env.NEXT_PUBLIC_SITE_URL?.startsWith("https://")
        ? [{ key: "Strict-Transport-Security", value: "max-age=31536000" }] : []),
    ] }, {
      source: "/messages",
      headers: [{ key:"Permissions-Policy", value:"camera=(), microphone=(self), geolocation=()" }],
    }, {
      source: "/api/mobile/dms/shared",
      headers: [{ key: "Content-Security-Policy", value: handoffPolicy }],
    }];
  },
  // Nested package.json files (e.g. under spikes/) confuse Turbopack's
  // workspace-root inference and crash the dev server with "Next.js package
  // not found". Pin the root explicitly to this repository.
  turbopack: {
    root: __dirname,
  },
  // Branding/DMS uploads use Server Actions with FormData; default 1 MB is too small.
  experimental: {
    agentUpgrade: "security",
    serverActions: {
      bodySizeLimit: "10mb",
    },
    // WORKSPACE.PERF.1 (WS.2, decision D2): re-enable the client router cache
    // for dynamic pages (Next 15 changed the default to 0s). Returning to a
    // workspace tab visited < 30s ago reuses the cached RSC payload — instant,
    // zero server work. Saves still see fresh data: server actions calling
    // revalidatePath/router.refresh() bypass this cache.
    staleTimes: {
      dynamic: 30,
      static: 300,
    },
  },
  // Check every shipping source file and generated production route contract.
  // Independent Deno/spike/test projects are not Next application entry points.
  typescript: {
    ignoreBuildErrors: false,
    tsconfigPath: "tsconfig.shipping.json",
  },
  // Native-binary server packages must not be bundled by Turbopack/Webpack.
  // @napi-rs/canvas ships pre-built .node files; pdf-parse and sharp also
  // use native bindings. Marking them external lets Node.js load them at
  // runtime without attempting to statically bundle the binary assets.
  serverExternalPackages: [
    "@napi-rs/canvas",
    "pdf-parse",
    "sharp",
    "mammoth",
    "xlsx",
  ],
};

export default nextConfig;
