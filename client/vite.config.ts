import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import type { Plugin } from "vite";

const APPROVED_VIEWPORT_WIDTHS = new Set([
  "767.9",
  "768",
  "1023.9",
  "1024",
  "1335.9",
  "1336",
]);

function enforceViewportBreakpoints(): Plugin {
  return {
    name: "enforce-viewport-breakpoints",
    buildStart() {
      const sourceRoot = join(process.cwd(), "src");
      const violations: string[] = [];

      const inspectDirectory = (directory: string) => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
          const filePath = join(directory, entry.name);

          if (entry.isDirectory()) {
            inspectDirectory(filePath);
            continue;
          }

          if (extname(filePath) !== ".css") continue;

          const source = readFileSync(filePath, "utf8");
          const mediaQueries = source.matchAll(/@media\s+([^\{]+)\{/g);

          for (const mediaQuery of mediaQueries) {
            const condition = mediaQuery[1];
            const widthValues = condition.matchAll(
              /(?:min|max)-width\s*:\s*([\d.]+)px/g,
            );

            for (const widthValue of widthValues) {
              if (APPROVED_VIEWPORT_WIDTHS.has(widthValue[1])) continue;

              const line = source.slice(0, mediaQuery.index).split("\n").length;
              violations.push(
                `${relative(process.cwd(), filePath)}:${line} uses ${widthValue[1]}px`,
              );
            }
          }
        }
      };

      inspectDirectory(sourceRoot);

      if (violations.length > 0) {
        this.error(
          [
            "Viewport media queries must use the four-size responsive system:",
            "mobile < 768, tablet portrait 768–1023.9, tablet landscape 1024–1335.9, desktop >= 1336.",
            ...violations,
          ].join("\n"),
        );
      }
    },
  };
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    enforceViewportBreakpoints(),
    react({
      include: "**/*.{ts,tsx}",
    }),
  ],
  server: {
    proxy: {
      "/api": {
        target: "http://localhost:5000", // Your Backend URL
        changeOrigin: true,
        secure: false,
      },
    },
  },
});
