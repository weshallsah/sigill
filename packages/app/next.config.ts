import type { NextConfig } from "next";
import path from "node:path";

const nextConfig: NextConfig = {
  turbopack: {
    root: path.join(__dirname, "../.."),
  },
  // The Zama relayer-sdk web bundle (`@zama-fhe/relayer-sdk/web`) is shipped as
  // ESM and pulls in a wasm-bindgen-rayon TFHE WASM module. Transpiling it lets
  // Next's webpack pipeline parse the package's modern ESM cleanly.
  transpilePackages: ["@zama-fhe/relayer-sdk"],
  // The TFHE WASM is wasm-bindgen-rayon based; webpack's default parser
  // misreads it (falls through to an unintended parser that aborts at init)
  // unless the import is routed through the real WASM loader. Enabling
  // asyncWebAssembly + topLevelAwait (+ layers) does exactly that, matching
  // what the production build expects.
  webpack: (config) => {
    config.experiments = {
      ...config.experiments,
      asyncWebAssembly: true,
      topLevelAwait: true,
      layers: true,
    };
    return config;
  },
  // tfhe's WASM is built against `WebAssembly.Memory({shared: true})`, which
  // the browser only hands out when the page is cross-origin isolated. Without
  // these headers, SharedArrayBuffer is `undefined`, the WASM falls back to
  // non-shared memory, and its linear-memory layout doesn't match what the
  // module was compiled for — every deserialize then reads at the wrong offset
  // ("Error serializing public key" with bytes pulled from inside the type-
  // name string). COEP `credentialless` (vs. `require-corp`) keeps SAB enabled
  // without forcing every cross-origin resource — RainbowKit/WalletConnect
  // popups, wallet icons, the Zama relayer/key endpoints — to send
  // `Cross-Origin-Resource-Policy`.
  async headers() {
    return [
      {
        source: "/:path*",
        headers: [
          { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
          { key: "Cross-Origin-Embedder-Policy", value: "credentialless" },
        ],
      },
    ];
  },
};

export default nextConfig;
