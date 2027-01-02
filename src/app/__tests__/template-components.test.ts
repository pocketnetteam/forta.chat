import { readdirSync, readFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parse } from "vue/compiler-sfc";

const SRC = resolve(__dirname, "../..");

/** Known without an import: Vue's and the router's own components. */
const BUILT_IN = new Set([
  "Component", "KeepAlive", "RouterLink", "RouterView", "Suspense", "Teleport", "Transition", "TransitionGroup",
]);

const vueFiles = (readdirSync(SRC, { recursive: true }) as string[]).filter((file) => file.endsWith(".vue"));

/** vite.config.ts registers whatever lies in src/shared/ui by its file name. */
const registered = new Set(
  vueFiles.filter((file) => file.startsWith("shared/ui/")).map((file) => basename(file, ".vue")),
);

interface TemplateNode { tag?: string; children?: unknown[] }

function componentTags(node: TemplateNode, into = new Set<string>()): Set<string> {
  if (node.tag && /^[A-Z]/.test(node.tag)) into.add(node.tag.split(".")[0]);
  for (const child of node.children ?? []) componentTags(child as TemplateNode, into);
  return into;
}

function unknownComponents(source: string, ownName?: string): string[] {
  const { descriptor } = parse(source);
  if (!descriptor.template?.ast) return [];
  const script = `${descriptor.script?.content ?? ""}\n${descriptor.scriptSetup?.content ?? ""}`;
  return [...componentTags(descriptor.template.ast as TemplateNode)].filter(
    (tag) => tag !== ownName && !BUILT_IN.has(tag) && !registered.has(tag) && !new RegExp(`\\b${tag}\\b`).test(script),
  );
}

// A component that nobody imports is no error for vue-tsc or the build: the
// place on the screen just stays empty. Easy to miss after a merge.
describe("components used in templates", () => {
  it("are imported in every file", () => {
    const missing = vueFiles.flatMap((file) =>
      unknownComponents(readFileSync(resolve(SRC, file), "utf-8"), basename(file, ".vue")).map((tag) => `${file}: <${tag}>`),
    );
    expect(vueFiles.length).toBeGreaterThan(100);
    expect(missing).toEqual([]);
  });

  it("notices a forgotten import", () => {
    expect(unknownComponents("<script setup>\n</script>\n<template><div><Forgotten /></div></template>")).toEqual(["Forgotten"]);
  });
});
