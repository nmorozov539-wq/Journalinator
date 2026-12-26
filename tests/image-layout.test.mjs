import { test } from "node:test";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import showdown from "showdown";

import { imageSections, withImageLayout } from "../scripts/document/image-layout.mjs";
import { parseDocument } from "../scripts/document/parse.mjs";
import { renderDocument, renderNoteBody } from "../scripts/document/render.mjs";
import { renderNote } from "../scripts/appearance/render/note.mjs";

globalThis.showdown = showdown;
globalThis.foundry = {
  utils: {
    escapeHTML: value => String(value).replace(/[&<>"']/g, ch => `&#${ch.charCodeAt(0)};`),
    cleanHTML: html => html
  }
};

const count = (html, fragment) => html.split(fragment).length - 1;

test("imageSections finds standalone inline and reference images with captions", () => {
  const body = [
    "# Title",
    "",
    "![First](https://example.test/a.png)",
    "## Caption heading",
    "*italic* line",
    "",
    "Body paragraph.",
    "",
    "![Ref][pic] <!--jn-image:left-->",
    "[pic]: https://example.test/ref.png \"T\""
  ].join("\n");
  const sections = imageSections(body);
  assert.equal(sections.length, 2);
  const [first, second] = sections;
  const firstLine = "![First](https://example.test/a.png)";
  assert.equal(first.start, body.indexOf(firstLine));
  assert.equal(first.end, first.start + firstLine.length);
  assert.equal(first.src, "https://example.test/a.png");
  assert.equal(first.layout, "inline");
  assert.equal(first.captionStart, first.end + 1);
  assert.equal(first.captionEnd, body.indexOf("\n\nBody paragraph"));
  assert.equal(first.caption, "## Caption heading\n*italic* line");

  const refLine = "![Ref][pic] <!--jn-image:left-->";
  assert.equal(second.start, body.indexOf(refLine));
  assert.equal(second.end, second.start + refLine.length);
  assert.equal(second.src, "https://example.test/ref.png");
  assert.equal(second.layout, "left");
  assert.equal(second.captionStart, second.end);
  assert.equal(second.captionEnd, second.end);
  assert.equal(second.caption, "");
});

test("imageSections handles consecutive images, blank lines and block boundaries", () => {
  const body = [
    "![One](one.png)",
    "Caption one",
    "![Two](two.png)",
    "![Three](three.png) <!--jn-image:right-->",
    "",
    "![Four](four.png)",
    "- list item",
    "",
    "```",
    "![Code](code.png)",
    "```"
  ].join("\n");
  const sections = imageSections(body);
  assert.deepEqual(sections.map(section => section.src), ["one.png", "two.png", "three.png", "four.png"]);
  assert.equal(sections[0].caption, "Caption one");
  assert.equal(sections[1].caption, "");
  assert.equal(sections[2].layout, "right");
  assert.equal(sections[2].caption, "");
  assert.equal(sections[3].caption, "", "a list block boundary ends the caption");
  assert.equal(sections.some(section => section.src === "code.png"), false,
    "code-fence image text is not a section");
  assert.equal(imageSections("Text ![inline](a.png) tail").length, 0,
    "ordinary inline mixed-prose images stay in the paragraph");
  assert.equal(imageSections("![](a.png)")[0].end, "![](a.png)".length);
  assert.equal(imageSections("![](a.png)")[0].captionStart, "![](a.png)".length);
});

test("imageSections normalizes CRLF offsets to LF Markdown", () => {
  const body = "# Title\r\n\r\n![A](a.png)\r\nCaption";
  const [section] = imageSections(body);
  const lf = body.replace(/\r\n/g, "\n");
  assert.equal(section.start, lf.indexOf("![A](a.png)"));
  assert.equal(section.src, "a.png");
  assert.equal(section.caption, "Caption");
  assert.equal(lf.slice(section.captionStart, section.captionEnd), "Caption");
});

test("withImageLayout round-trips markers while preserving alt, URL and titles", () => {
  const body = [
    "# Title",
    "",
    "![Alt text](<https://example.test/a b.png> \"Title\")",
    "Caption",
    "",
    "![Ref][pic]",
    "",
    "[pic]: https://example.test/p.png"
  ].join("\n");
  const left = withImageLayout(body, 0, "left");
  assert.match(left, /!\[Alt text\]\(<https:\/\/example\.test\/a b\.png> "Title"\) <!--jn-image:left-->/);
  assert.equal(imageSections(left)[0].layout, "left");
  assert.equal(imageSections(left)[0].src, "https://example.test/a b.png");
  assert.equal(imageSections(left)[0].caption, "Caption");

  const right = withImageLayout(left, 0, "right");
  assert.equal(imageSections(right)[0].layout, "right");
  assert.equal(count(right, "<!--jn-image:"), 1, "replacing a marker never stacks markers");

  const inline = withImageLayout(right, 0, "inline");
  assert.equal(inline, body);
  assert.equal(imageSections(inline)[0].layout, "inline");

  const refLeft = withImageLayout(inline, 1, "left");
  assert.match(refLeft, /!\[Ref\]\[pic\] <!--jn-image:left-->/);
  assert.equal(imageSections(refLeft)[1].layout, "left");
  assert.equal(imageSections(refLeft)[1].src, "https://example.test/p.png");
  assert.equal(withImageLayout(inline, 99, "left"), inline, "out-of-range index is a no-op");
});

test("ordinary image markdown renders as an inline figure with a quiet caption", () => {
  const body = [
    "# Field note",
    "",
    "![Harbour](https://example.test/harbour.png \"Morning\")",
    "## First light",
    "*The tide clock*",
    "",
    "Body after both."
  ].join("\n");
  const { parsed, html } = renderNoteBody(body);
  assert.doesNotMatch(html, /jn-profile-caption|jn-card-profile/,
    "ordinary title+image never uses legacy Profile formatting");
  assert.match(html, /<figure class="jn-image jn-image-inline" data-jn-image-layout="inline"/);
  assert.match(html, /<img class="jn-image-photo" src="https:\/\/example\.test\/harbour\.png" alt="Harbour" title="Morning">/);
  assert.match(html, /<figcaption class="jn-image-caption">/);
  assert.match(html, /<h2>First light<\/h2>/);
  assert.match(html, /<em>The tide clock<\/em>/);
  assert.doesNotMatch(html, /jn-image:(?:left|right)/, "layout markers never leak into reader HTML");
  assert.ok(html.indexOf("Field note") < html.indexOf("harbour.png"));
  assert.ok(html.indexOf("harbour.png") < html.indexOf("First light"));
  assert.ok(html.indexOf("First light") < html.indexOf("Body after both."));
  assert.equal(count(html, "Field note"), 1);
  assert.equal(count(html, "<figcaption"), 1);
  assert.equal(parsed.body, body, "rendering never rewrites stored Markdown");
});

test("plain caption newlines stay visible line breaks in the reader", () => {
  const body = "![Photo](photo.png)\nplain caption\nsecond plain caption";
  const html = renderNoteBody(body).html;
  const caption = html.match(/<figcaption class="jn-image-caption">([\s\S]*?)<\/figcaption>/)?.[1] ?? "";
  assert.match(caption, /plain caption\s*<br\s*\/?>\s*second plain caption/i,
    "a single newline remains a visible line break rather than collapsing");
  assert.equal(count(caption, "plain caption"), 2);
});

test("side layouts render in the same figure and captions are optional", () => {
  const body = [
    "![Left](left.png) <!--jn-image:left-->",
    "Caption left",
    "",
    "![Right](right.png) <!--jn-image:right-->",
    "",
    "![Plain](plain.png)"
  ].join("\n");
  const html = renderNoteBody(body).html;
  assert.match(html, /<figure class="jn-image jn-image-left" data-jn-image-layout="left"/);
  assert.match(html, /<figure class="jn-image jn-image-right" data-jn-image-layout="right"/);
  assert.match(html, /<figure class="jn-image jn-image-inline" data-jn-image-layout="inline"/);
  assert.equal(count(html, "<figcaption"), 1, "images without a following line have no empty caption");
  assert.doesNotMatch(html, /Write a caption|CaptionHint/);
  assert.doesNotMatch(html, /jn-image:left|jn-image:right/);
});

test("multiple images, reference links, inline prose images, tasks and code survive", () => {
  const body = [
    "Inline prose ![small](small.png) continues here.",
    "",
    "![Ref][pic]",
    "Reference caption",
    "",
    "- [ ] open task",
    "- [x] done",
    "",
    "```md",
    "![not an image](ignored.png)",
    "```",
    "",
    "[link](https://example.test/page)",
    "",
    "[pic]: <https://example.test/ref.png> \"Ref title\""
  ].join("\n");
  const html = renderNoteBody(body, { sanitizer: html => html }).html;
  assert.match(html, /<p>Inline prose <img[^>]*src="small\.png"[^>]*> continues here\.<\/p>/);
  assert.equal(count(html, "class=\"jn-image-photo\""), 1);
  assert.match(html, /src="https:\/\/example\.test\/ref\.png" alt="Ref" title="Ref title"/);
  assert.match(html, /Reference caption/);
  assert.match(html, /type="checkbox"[^>]*disabled/);
  assert.match(html, /type="checkbox"[^>]*checked/);
  assert.match(html, /<pre><code[^>]*>!\[not an image\]\(ignored\.png\)/);
  assert.match(html, /href="https:\/\/example\.test\/page"[^>]*target="_blank"/);
  assert.doesNotMatch(html, /\[pic\]:/);
});

test("image attributes and captions stay sanitized and escaped", () => {
  const body = [
    "![quote\" onerror=\"globalThis.__bad=1](https://example.test/a.png)",
    "Caption <script>globalThis.__bad=2</script>",
    "",
    "After."
  ].join("\n");
  const sanitizer = html => String(html).replace(/<script[\s\S]*?<\/script>/gi, "");
  const html = renderNoteBody(body, { sanitizer }).html;
  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /globalThis\.__bad=2/);
  assert.match(html, /Caption/);
  assert.match(html, /After\./);
  const doc = new JSDOM(`<!doctype html><body>${html}</body>`).window.document;
  const img = doc.querySelector(".jn-image-photo");
  assert.equal(img.hasAttribute("onerror"), false);
  assert.match(img.getAttribute("alt"), /onerror/);
});

test("renderNote Auto renders ordinary title+image as Document with image sections and real measurement", () => {
  const doc = new JSDOM("<!doctype html><html><body></body></html>").window.document;
  const body = [
    "# Trail",
    "",
    "![Map](map.png) <!--jn-image:left-->",
    "## North ridge",
    "A quiet *route* note.",
    "",
    "Body below."
  ].join("\n");
  let heightCall = null;
  const measure = payload => {
    if (payload.kind === "text") return 120;
    if (payload.kind === "height") {
      heightCall = payload;
      return 512;
    }
    return null;
  };
  const rendered = renderNote({
    appearance: { rendererId: "journalinator:auto", autoRenderers: [] },
    body,
    legacySelectedLayout: "plain",
    document: doc,
    sanitizer: html => html,
    measure
  });
  assert.equal(rendered.effectiveRendererId, "journalinator:document");
  assert.match(rendered.html, /<h1 class="jn-note-title">Trail<\/h1>/);
  assert.match(rendered.html, /<figure class="jn-image jn-image-left"/);
  assert.match(rendered.html, /<figcaption class="jn-image-caption">/);
  assert.match(rendered.html, /<h2>North ridge<\/h2>/);
  assert.match(rendered.html, /<em>route<\/em>/);
  assert.doesNotMatch(rendered.html, /jn-profile-caption|jn-image:(?:left|right)/);
  assert.equal(rendered.measurement.height, 512, "measured rendered height is used");
  assert.equal(rendered.measurement.policy.widths[0], 300);
  assert.ok(heightCall?.html.includes("jn-image jn-image-left"), "real render html is measured");
  assert.notEqual(heightCall?.layout, "profile", "ordinary image note is not measured as Profile");
  const paper = rendered.fragment.firstElementChild;
  assert.equal(paper.querySelectorAll(".jn-image").length, 1);
  assert.doesNotMatch(paper.className, /jn-card-profile/);
});

test("explicit legacy stored Profile remains readable through renderNote", () => {
  const doc = new JSDOM("<!doctype html><html><body></body></html>").window.document;
  const body = "# Legacy\n\n![Portrait](p.png)\n\n## Caption\n\nBody";
  const rendered = renderNote({
    appearance: { rendererId: "journalinator:auto", autoRenderers: [] },
    body,
    legacySelectedLayout: "profile",
    document: doc,
    sanitizer: html => html
  });
  assert.equal(rendered.effectiveRendererId, "journalinator:profile");
  assert.match(rendered.html, /jn-profile-caption/);
  assert.match(rendered.html, /<img[^>]*src="p\.png"/);
});

test("plain renderer keeps inline prose images and headings ordinary", () => {
  const body = "# Agent\n\n![](p.png)\n\n## Caption\n\nBody";
  const rendered = renderNote({
    appearance: { rendererId: "journalinator:plain" },
    body,
    document: new JSDOM("<!doctype html><html><body></body></html>").window.document,
    sanitizer: html => html
  });
  assert.doesNotMatch(rendered.html, /jn-profile-caption/);
  assert.match(rendered.html, /<h2>Caption<\/h2>/);
  assert.match(rendered.html, /class="jn-image-photo"/);
});

test("fail-closed sanitizer keeps image figures inert", () => {
  const original = globalThis.foundry.utils.cleanHTML;
  delete globalThis.foundry.utils.cleanHTML;
  try {
    const rendered = renderNoteBody("# Title\n\n![A](a.png)", { sanitizer: undefined }).html;
    assert.doesNotMatch(rendered, /<img/i);
    assert.match(rendered, /&lt;figure|&lt;img/);
  } finally {
    globalThis.foundry.utils.cleanHTML = original;
  }
});

test("without Showdown the marker does not leak into plain reader output", () => {
  const saved = globalThis.showdown;
  globalThis.showdown = undefined;
  try {
    const html = renderDocument(parseDocument("![A](a.png) <!--jn-image:left-->\nCaption"));
    assert.doesNotMatch(html, /jn-image:left/);
    assert.match(html, /!\[A\]\(a\.png\)/);
  } finally {
    globalThis.showdown = saved;
  }
});
