// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach } from "vitest";
import { mount } from "@vue/test-utils";

const { openExternalUrl } = vi.hoisted(() => ({ openExternalUrl: vi.fn() }));
vi.mock("@/shared/lib/open-external-url", () => ({ openExternalUrl }));

import ArticleBody from "../ArticleBody.vue";

const json = (blocks: unknown[]): string => JSON.stringify({ blocks });

describe("ArticleBody", () => {
  it("renders Editor.js paragraphs as readable text", () => {
    const w = mount(ArticleBody, {
      props: {
        raw: json([
          { type: "paragraph", data: { text: "First" } },
          { type: "header", data: { text: "Title", level: 2 } },
          { type: "paragraph", data: { text: "Second" } },
        ]),
      },
    });
    const text = w.text();
    expect(text).not.toContain('"blocks"');
    expect(text).not.toContain('"paragraph"');
    expect(text).toContain("First");
    expect(text).toContain("Title");
    expect(text).toContain("Second");
  });

  it("URI-decodes articleEncode'd block text (no raw %XX in the UI)", () => {
    const w = mount(ArticleBody, {
      props: {
        raw: json([
          { type: "paragraph", data: { text: encodeURIComponent("Путешествие") } },
          { type: "paragraph", data: { text: encodeURIComponent("Un viaje que resultó") } },
        ]),
      },
    });
    expect(w.text()).toContain("Путешествие");
    expect(w.text()).toContain("Un viaje que resultó");
    expect(w.text()).not.toContain("%D0");
    expect(w.text()).not.toContain("%20");
  });

  it("preserves safe inline tags via v-html", () => {
    const w = mount(ArticleBody, {
      props: {
        raw: json([
          { type: "paragraph", data: { text: '<b>Bold</b> <a href="https://x.com">link</a>' } },
        ]),
      },
    });
    expect(w.html()).toContain("<b>Bold</b>");
    expect(w.html()).toContain('href="https://x.com"');
  });

  it("strips dangerous content (script, onclick)", () => {
    const w = mount(ArticleBody, {
      props: {
        raw: json([
          { type: "paragraph", data: { text: '<script>alert(1)</script><b onclick="evil()">Click</b>' } },
        ]),
      },
    });
    const html = w.html().toLowerCase();
    expect(html).not.toContain("<script");
    expect(html).not.toContain("onclick");
    expect(html).not.toContain("alert(1)");
    expect(w.html()).toContain("<b>Click</b>");
  });

  it("renders non-JSON input as-is when forceWrap=false (default)", () => {
    const w = mount(ArticleBody, {
      props: { raw: "Plain text message" },
    });
    expect(w.text()).toContain("Plain text message");
  });

  it("escapes HTML in non-JSON input safely", () => {
    const w = mount(ArticleBody, {
      props: { raw: "<script>alert(1)</script>plain" },
    });
    expect(w.html().toLowerCase()).not.toContain("<script");
  });

  it("renders empty for empty raw", () => {
    const w = mount(ArticleBody, { props: { raw: "" } });
    expect(w.text()).toBe("");
  });

  it("renders ordered list", () => {
    const w = mount(ArticleBody, {
      props: {
        raw: json([{ type: "list", data: { style: "ordered", items: ["A", "B"] } }]),
      },
    });
    expect(w.html()).toMatch(/<ol[^>]*>/);
    expect(w.text()).toContain("A");
    expect(w.text()).toContain("B");
  });

  it("renders quote as blockquote", () => {
    const w = mount(ArticleBody, {
      props: {
        raw: json([{ type: "quote", data: { text: "wisdom", caption: "sage" } }]),
      },
    });
    expect(w.html()).toMatch(/<blockquote[^>]*>/);
    expect(w.text()).toContain("wisdom");
    expect(w.text()).toContain("sage");
  });
});

describe("ArticleBody links", () => {
  beforeEach(() => openExternalUrl.mockReset());

  it("highlights bare URLs in plain-text posts", () => {
    const w = mount(ArticleBody, { props: { raw: "Read https://example.com/a please" } });
    const a = w.find("a");
    expect(a.exists()).toBe(true);
    expect(a.attributes("href")).toBe("https://example.com/a");
    expect(a.attributes("target")).toBe("_blank");
  });

  it("opens http(s) links through openExternalUrl, not the WebView", async () => {
    const w = mount(ArticleBody, {
      props: { raw: json([{ type: "paragraph", data: { text: 'x <a href="https://x.com"><b>go</b></a>' } }]) },
    });
    await w.find("b").trigger("click");
    expect(openExternalUrl).toHaveBeenCalledWith("https://x.com");
  });

  it("leaves mailto links to the default handler", async () => {
    const w = mount(ArticleBody, {
      props: { raw: json([{ type: "paragraph", data: { text: '<a href="mailto:a@b.c">m</a>' } }]) },
    });
    await w.find("a").trigger("click");
    expect(openExternalUrl).not.toHaveBeenCalled();
  });
});
