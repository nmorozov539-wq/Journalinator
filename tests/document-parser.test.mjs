import { test } from "node:test";
import assert from "node:assert/strict";
import { parseDocument, isOffsetInCodeOrComment } from "../scripts/document/parse.mjs";

const blockTypes = parsed => parsed.blocks.map(block => block.type);

test("title: only a top-level ATX H1 on physical line 1", () => {
  const plain = parseDocument("# Ada");
  assert.equal(plain.title.present, true);
  assert.equal(plain.title.empty, false);
  assert.equal(plain.title.text, "Ada");
  assert.equal(plain.title.raw, "# Ada");
  assert.equal(plain.title.line, 0);

  assert.equal(parseDocument("# Ada ##").title.text, "Ada");
  assert.equal(parseDocument("# Ada#").title.text, "Ada#");
  assert.equal(parseDocument("   # Ada").title.text, "Ada");
  assert.equal(parseDocument("#\tAda").title.text, "Ada");
  assert.equal(parseDocument("## Ada").title, null);
  assert.equal(parseDocument("#Ada").title, null, "ATX needs a space after the hashes");
  assert.equal(parseDocument("    # Ada").title, null, "four spaces is indented code");
  assert.equal(parseDocument("> # Ada").title, null);
  assert.equal(parseDocument("- # Ada").title, null);
  assert.equal(parseDocument("\n# Ada").title, null, "a leading blank line blocks the title");
  assert.equal(parseDocument("<!-- comment -->\n# Ada").title, null, "a leading comment blocks the title");
  assert.equal(parseDocument("<!-- comment -->\n# Ada").title, null);
});

test("title: CRLF and lone CR are normalised while offsets stay meaningful", () => {
  const crlf = parseDocument("# Ada\r\n---\r\nbody");
  assert.equal(crlf.body, "# Ada\n---\nbody");
  assert.equal(crlf.title.text, "Ada");
  assert.deepEqual(crlf.underline, { start: 6, end: 9, line: 1 });
  assert.equal(crlf.body.slice(crlf.title.start, crlf.title.end), "# Ada");

  const cr = parseDocument("# Ada\r---\rbody");
  assert.equal(cr.body, "# Ada\n---\nbody");
  assert.equal(cr.title.text, "Ada");
  assert.equal(cr.underline.line, 1);
});

test("title: empty H1 is an editing affordance, not usable title text", () => {
  for (const body of ["#", "# ", "#   "]) {
    const parsed = parseDocument(body);
    assert.equal(parsed.title.present, true, body);
    assert.equal(parsed.title.empty, true, body);
    assert.equal(parsed.title.text, "", body);
  }
});

test("headings: later and non-top-level H1s are not titles", () => {
  const later = parseDocument("# Ada\n\n# Later");
  assert.equal(later.title.text, "Ada");
  const laterHeading = later.blocks.find(block => block.type === "heading");
  assert.equal(laterHeading.level, 1);
  assert.equal(laterHeading.text, "Later");

  const quoted = parseDocument("> # Quoted");
  assert.equal(quoted.title, null);
  assert.deepEqual(blockTypes(quoted), ["quote"]);

  const listed = parseDocument("- # Listed");
  assert.equal(listed.title, null);
  assert.deepEqual(blockTypes(listed), ["list"]);

  const raw = parseDocument("<h1>Raw HTML</h1>");
  assert.equal(raw.title, null);
  assert.deepEqual(blockTypes(raw), ["html"]);

  const duplicate = parseDocument("# Same\n\n# Same");
  assert.equal(duplicate.title.text, "Same");
  assert.equal(duplicate.blocks.filter(block => block.type === "heading")[0].text, "Same");
});

test("underline: a standalone --- after a heading is an underline", () => {
  const adjacent = parseDocument("# Ada\n---\nbody");
  assert.deepEqual(adjacent.underline, { start: 6, end: 9, line: 1 });
  assert.deepEqual(blockTypes(adjacent), ["title", "underline", "paragraph"]);

  const blankBetween = parseDocument("# Ada\n\n---\nbody");
  assert.deepEqual(blankBetween.underline, { start: 7, end: 10, line: 2 });
  assert.equal(blankBetween.effectiveLayout, "plain");

  const commentBetween = parseDocument("# Ada\n<!-- c -->\n---");
  assert.equal(commentBetween.underline.line, 2);
  assert.equal(commentBetween.blocks.find(block => block.type === "underline").type, "underline");

  const heading = parseDocument("# Ada\n\n## Sub\n---");
  assert.equal(heading.underline, null, "only the note title underline is exposed");
  assert.equal(heading.blocks.find(block => block.type === "heading").underlined, true);

  const otherBreak = parseDocument("# Ada\n***");
  assert.equal(otherBreak.underline, null);
  assert.deepEqual(blockTypes(otherBreak), ["title", "divider"]);

  const twice = parseDocument("# Ada\n---\n---");
  assert.equal(twice.blocks.filter(block => block.type === "underline").length, 1);
  assert.equal(twice.blocks.filter(block => block.type === "divider").length, 1);
});

test("divider: --- after plain text never forms a setext heading", () => {
  const dashed = parseDocument("Text\n---\nmore");
  assert.equal(dashed.underline, null);
  assert.deepEqual(blockTypes(dashed), ["paragraph", "divider", "paragraph"]);

  const equals = parseDocument("Text\n===");
  assert.equal(equals.underline, null);
  assert.ok(!equals.blocks.some(block => block.type === "heading"));
  assert.deepEqual(blockTypes(equals), ["paragraph", "paragraph"]);

  const indentedEquals = parseDocument("Text\n   ===");
  assert.deepEqual(blockTypes(indentedEquals), ["paragraph", "paragraph"]);

  const divider = parseDocument("---");
  assert.deepEqual(blockTypes(divider), ["divider"]);
});

test("tables: separator rows stay inside tables and are never dividers", () => {
  const table = parseDocument("| A | B |\n| --- | --- |\n| a | --- |");
  assert.deepEqual(blockTypes(table), ["table"]);

  const bare = parseDocument("a | ---");
  assert.deepEqual(blockTypes(bare), ["paragraph"]);
  assert.ok(!bare.blocks.some(block => block.type === "divider"));

  const separatorOnly = parseDocument("| --- |");
  assert.deepEqual(blockTypes(separatorOnly), ["paragraph"]);

  const singleColumn = parseDocument("| A |\n| --- |\n| 1 |");
  assert.deepEqual(blockTypes(singleColumn), ["table"]);
});

test("fenced code: matching lengths, longer closers and both fence characters", () => {
  const backticks = parseDocument("```js\n# Not title\n---\n![a](b)\n```\n# Real");
  assert.equal(backticks.title, null, "the H1 after a fence is not on line 1");
  assert.deepEqual(backticks.imageSources, []);
  assert.ok(!backticks.blocks.some(block => block.type === "divider"));
  assert.equal(backticks.blocks[0].type, "code");
  assert.equal(backticks.blocks[0].codeKind, "fenced");
  assert.equal(backticks.codeRanges.length, 1);

  const longerCloser = parseDocument("```\n# no\n````\n# Real");
  assert.equal(longerCloser.blocks[0].type, "code");
  assert.equal(longerCloser.blocks[1].type, "heading");

  const tildes = parseDocument("~~~~\n<!-- not a comment -->\n~~~\n~~~~\n# Real");
  assert.equal(tildes.commentRanges.length, 0, "comment syntax inside a tilde fence is code");
  assert.equal(tildes.blocks[0].type, "code");
  assert.equal(tildes.blocks[0].end, tildes.body.indexOf("\n# Real"));

  const unclosed = parseDocument("```\n# not\n![a](b)");
  assert.equal(unclosed.blocks.length, 1);
  assert.equal(unclosed.blocks[0].type, "code");
  assert.deepEqual(unclosed.imageSources, []);
});

test("indented code: four spaces is code, including comment-looking lines", () => {
  const parsed = parseDocument("    # Not title\n    <!-- not comment -->\n    ![a](b)\n\n# Real");
  assert.equal(parsed.title, null);
  assert.equal(parsed.blocks[0].type, "code");
  assert.equal(parsed.blocks[0].codeKind, "indented");
  assert.deepEqual(parsed.commentRanges, []);
  assert.deepEqual(parsed.imageSources, []);
  assert.equal(parsed.blocks[1].type, "heading");
  assert.equal(isOffsetInCodeOrComment(parsed, 4), true);
  assert.equal(isOffsetInCodeOrComment(parsed, parsed.blocks[0].end + 2), false);
});

test("comments: multi-line comments are inert and tolerated between profile slots", () => {
  const comment = parseDocument("<!--\n# Not title\n---\n![a](b)\n-->");
  assert.equal(comment.title, null);
  assert.deepEqual(comment.imageSources, []);
  assert.equal(comment.commentRanges.length, 1);
  assert.equal(comment.commentRanges[0][0], 0);
  assert.equal(comment.commentRanges[0][1], comment.body.length);

  const between = parseDocument("# Ada\n\n<!-- note -->\n\n![a](b)", { selectedLayout: "profile" });
  assert.equal(between.effectiveLayout, "profile");
  assert.equal(between.profile.portrait.src, "b");
  assert.equal(between.profileIssue, null);

  const inline = parseDocument("# Ada <!-- hidden -->\n\nbody");
  assert.equal(inline.title.text, "Ada");
  assert.equal(inline.commentRanges.length, 1);

  const leadingInline = parseDocument("<!-- c --> # Ada\nbody");
  assert.equal(leadingInline.title, null, "line 1 still starts with a comment");
  assert.equal(leadingInline.blocks[0].type, "heading");
  assert.equal(leadingInline.blocks[0].text, "Ada");
  assert.equal(leadingInline.blocks[0].level, 1);

  const inlineCode = parseDocument("`<!-- not a comment -->`");
  assert.deepEqual(inlineCode.commentRanges, [], "comment syntax inside inline code is inert");
});

test("blockquotes, lists, task lists and reference definitions are contextual", () => {
  const quote = parseDocument("> # Quoted\n> ---\n> ![a](b)");
  assert.deepEqual(blockTypes(quote), ["quote"]);
  assert.deepEqual(quote.imageSources, ["b"], "images in quotes are still ordinary body images");
  assert.equal(quote.title, null);
  assert.ok(!quote.blocks.some(block => block.type === "heading"));

  const list = parseDocument("- one\n  - [x] nested\n- [ ] two");
  assert.deepEqual(blockTypes(list), ["list"]);

  const nestedHeading = parseDocument("- item\n\n  # Nested heading");
  assert.deepEqual(blockTypes(nestedHeading), ["list"], "an indented heading stays inside the list block");

  const definitions = parseDocument("[id]: <https://example.test/a.png> \"Title\"");
  assert.deepEqual(blockTypes(definitions), ["definition"]);
});

test("profile: valid inline structure consumes title, portrait, caption and rest", () => {
  const body = "# Ada\n---\n![Portrait](https://example.test/p.png \"Me\")\n\n## Caption\n\nBody text";
  const parsed = parseDocument(body, { selectedLayout: "profile" });
  assert.equal(parsed.effectiveLayout, "profile");
  assert.equal(parsed.selectedLayout, "profile");
  assert.equal(parsed.profileIssue, null);
  assert.equal(parsed.profile.portrait.kind, "inline");
  assert.equal(parsed.profile.portrait.src, "https://example.test/p.png");
  assert.equal(parsed.profile.portrait.alt, "Portrait");
  assert.equal(parsed.profile.portrait.valid, true);
  assert.equal(parsed.profile.caption.text, "Caption");
  assert.equal(parsed.profile.caption.raw, "## Caption");
  assert.equal(parsed.body.slice(parsed.profile.restStart).trim(), "Body text");
});

test("profile: reference portraits resolve definitions later and keep source exact", () => {
  const bodies = [
    "# Ada\n\n![Alt][pic]\n\n[pic]: <https://example.test/p.png> \"T\"",
    "# Ada\n\n![Alt][]\n\n[alt]: https://example.test/p.png",
    "# Ada\n\n![Alt][PIC]\n\n[Pic]: https://example.test/p.png (Paren title)"
  ];
  for (const body of bodies) {
    const parsed = parseDocument(body, { selectedLayout: "profile" });
    assert.equal(parsed.effectiveLayout, "profile", body);
    assert.equal(parsed.profile.portrait.kind, "reference", body);
    assert.equal(parsed.profile.portrait.src, "https://example.test/p.png", body);
    assert.equal(parsed.profile.portrait.alt, "Alt", body);
  }
});

test("definitions are exposed additively for render-time image resolution", () => {
  const parsed = parseDocument([
    "# Ada",
    "",
    "![Alt][pic]",
    "",
    "[pic]: <https://x/y z.png> \"T\""
  ].join("\n"));
  assert.deepEqual(parsed.definitions, [{
    label: "pic",
    rawLabel: "pic",
    destination: "https://x/y z.png",
    title: "T"
  }]);
});

test("profile: broken URLs are structurally valid, extra images are ordinary content", () => {
  const parsed = parseDocument("# Ada\n\n![a](https://broken.invalid/nope.png)\n\n![b](https://example.test/b.png)", {
    selectedLayout: "profile"
  });
  assert.equal(parsed.effectiveLayout, "profile");
  assert.equal(parsed.profileIssue, null);
  assert.equal(parsed.profile.portrait.src, "https://broken.invalid/nope.png");
  assert.deepEqual(parsed.imageSources, [
    "https://broken.invalid/nope.png",
    "https://example.test/b.png"
  ]);
});

test("profile: missing optional divider or caption never invalidates", () => {
  const noDivider = parseDocument("# Ada\n![a](b)", { selectedLayout: "profile" });
  assert.equal(noDivider.effectiveLayout, "profile");
  assert.equal(noDivider.underline, null);
  assert.equal(noDivider.profile.caption, null);

  const emptyCaption = parseDocument("# Ada\n![a](b)\n## ", { selectedLayout: "profile" });
  assert.equal(emptyCaption.effectiveLayout, "profile");
  assert.equal(emptyCaption.profile.caption.text, "");
});

test("profile issue: missing-title", () => {
  const parsed = parseDocument("Just body text", { selectedLayout: "profile" });
  assert.equal(parsed.effectiveLayout, "plain");
  assert.equal(parsed.selectedLayout, "profile");
  assert.deepEqual(parsed.profileIssue, {
    code: "missing-title",
    messageKey: "JN.Profile.NeedsTitle"
  });
});

test("profile issue: title-not-first, including image-first order", () => {
  const text = parseDocument("Some text\n\n# Later title", { selectedLayout: "profile" });
  assert.equal(text.profileIssue.code, "title-not-first");
  assert.equal(text.profileIssue.messageKey, "JN.Profile.MoveTitle");
  assert.equal(text.effectiveLayout, "plain");

  const imageFirst = parseDocument("![a](b)\n\n# Later title", { selectedLayout: "profile" });
  assert.equal(imageFirst.profileIssue.code, "title-not-first");

  const emptyAffordance = parseDocument("# \n\n# Later", { selectedLayout: "profile" });
  assert.equal(emptyAffordance.profileIssue.code, "title-not-first");
});

test("profile issue: missing-portrait", () => {
  const parsed = parseDocument("# Ada\n\nBody only", { selectedLayout: "profile" });
  assert.equal(parsed.effectiveLayout, "plain");
  assert.deepEqual(parsed.profileIssue, {
    code: "missing-portrait",
    messageKey: "JN.Profile.NeedsPortrait"
  });
  assert.equal(parsed.profile.portrait, null);
});

test("profile issue: portrait-out-of-order", () => {
  const parsed = parseDocument("# Ada\n\nVisible text\n\n![a](b)", { selectedLayout: "profile" });
  assert.equal(parsed.effectiveLayout, "plain");
  assert.deepEqual(parsed.profileIssue, {
    code: "portrait-out-of-order",
    messageKey: "JN.Profile.MovePortrait"
  });
  assert.equal(parsed.profile.portrait, null, "an out-of-order image is not the profile portrait");
});

test("profile issue: standalone portrait in a soft-break paragraph is out of order", () => {
  const parsed = parseDocument("# Ada\nhello\n![p](a.png)", { selectedLayout: "profile" });
  assert.equal(parsed.effectiveLayout, "plain");
  assert.deepEqual(parsed.profileIssue, {
    code: "portrait-out-of-order",
    messageKey: "JN.Profile.MovePortrait"
  });
  assert.equal(parsed.profile.portrait, null);

  const noImage = parseDocument("# Ada\nhello", { selectedLayout: "profile" });
  assert.equal(noImage.profileIssue.code, "missing-portrait");
});

test("profile issue: invalid-portrait", () => {
  for (const portrait of ["![a](b", "![]()", "![a][missing]"]) {
    const parsed = parseDocument(`# Ada\n\n${portrait}`, { selectedLayout: "profile" });
    assert.equal(parsed.effectiveLayout, "plain", portrait);
    assert.deepEqual(parsed.profileIssue, {
      code: "invalid-portrait",
      messageKey: "JN.Profile.CompletePortrait"
    }, portrait);
  }
});

test("layout switching never mutates body and keeps the selected layout", () => {
  const body = "# Ada\r\n\r\nbody without a portrait";
  const before = body;
  const plain = parseDocument(body, { selectedLayout: "plain" });
  const profile = parseDocument(body, { selectedLayout: "profile" });
  assert.equal(body, before);
  assert.equal(plain.body, profile.body);
  assert.equal(plain.selectedLayout, "plain");
  assert.equal(profile.selectedLayout, "profile");
  assert.equal(profile.effectiveLayout, "plain");
});

test("imageSources: source order, duplicates, and outside code/comments/inline code", () => {
  const body = [
    "# Ada",
    "",
    "`![inline](https://example.test/inline.png)`",
    "",
    "![one](https://example.test/one.png) ![one again](https://example.test/one.png)",
    "",
    "<!-- ![comment](https://example.test/comment.png) -->",
    "",
    "```",
    "![code](https://example.test/code.png)",
    "```",
    "",
    "![ref][later]",
    "",
    "<img src=\"https://example.test/raw.png\">",
    "",
    "[later]: https://example.test/later.png"
  ].join("\n");
  const parsed = parseDocument(body);
  assert.deepEqual(parsed.imageSources, [
    "https://example.test/one.png",
    "https://example.test/one.png",
    "https://example.test/later.png"
  ]);
});

test("fenced code inside a blockquote is inert for images and comments", () => {
  const parsed = parseDocument("> ```\n> # not title\n> ![a](https://example.test/in-quote.png)\n> <!-- code -->\n> ```");
  assert.deepEqual(parsed.imageSources, []);
  assert.deepEqual(parsed.commentRanges, []);
  assert.equal(parsed.codeRanges.length, 1);
  assert.equal(parsed.title, null);
});

test("raw HTML h1/img never become title or portrait slots", () => {
  const raw = parseDocument("<h1>Raw</h1>\n\n<img src=\"https://example.test/x.png\">", {
    selectedLayout: "profile"
  });
  assert.equal(raw.title, null);
  assert.equal(raw.profile.portrait, null);
  assert.deepEqual(raw.imageSources, []);
  assert.ok(raw.blocks.every(block => block.type === "html"));
  assert.equal(raw.profileIssue.code, "missing-title");

  const rawAfterTitle = parseDocument("# Ada\n\n<img src=\"https://example.test/x.png\">", {
    selectedLayout: "profile"
  });
  assert.equal(rawAfterTitle.profileIssue.code, "missing-portrait");
});

test("presentation: blank, document and profile are inferred from the body", () => {
  assert.equal(parseDocument("").presentation, "blank");
  assert.equal(parseDocument("   \n\n  ").presentation, "blank");
  assert.equal(parseDocument("# ").presentation, "blank", "an empty H1 is still untitled");
  assert.equal(parseDocument("Just body text").presentation, "blank");

  assert.equal(parseDocument("# Ada").presentation, "document");
  assert.equal(parseDocument("# Ada\n\nBody").presentation, "document");

  assert.equal(parseDocument("# Ada\n\n![](https://example.test/p.png)").presentation, "profile");
  assert.equal(
    parseDocument("# Ada\n\n\n![](https://example.test/p.png)\n\n\n## Caption\n\nBody").presentation,
    "profile",
    "blank lines around the portrait and optional caption are allowed"
  );
});

test("profile layout is inferred regardless of the stored selection", () => {
  const body = "# Ada\n\n![](https://example.test/p.png)";
  const plainSelected = parseDocument(body, { selectedLayout: "plain" });
  assert.equal(plainSelected.selectedLayout, "plain");
  assert.equal(plainSelected.effectiveLayout, "profile");
  assert.equal(plainSelected.presentation, "profile");

  const noSelection = parseDocument(body);
  assert.equal(noSelection.selectedLayout, "plain");
  assert.equal(noSelection.effectiveLayout, "profile");
});

test("changing content changes presentation without a Layout action", () => {
  const blank = parseDocument("");
  assert.equal(blank.presentation, "blank");
  const titled = parseDocument("# Typed title");
  assert.equal(titled.presentation, "document");
  const profiled = parseDocument("# Typed title\n\n![](https://example.test/p.png)\n\n## Annotation");
  assert.equal(profiled.presentation, "profile");
  assert.equal(profiled.effectiveLayout, "profile");
  const cleared = parseDocument("# Typed title\n\nText only");
  assert.equal(cleared.presentation, "document");
  assert.equal(cleared.effectiveLayout, "plain");
});

test("invalid profile structure falls back to document/plain and preserves source", () => {
  const body = "# Your cool title\n\nVisible text\n\n![](image-link-here)\n\n## Your cool annotation";
  const parsed = parseDocument(body, {
    selectedLayout: "profile",
    template: { id: "profile", slots: { title: true, image: true, annotation: true } }
  });
  assert.equal(parsed.presentation, "document");
  assert.equal(parsed.effectiveLayout, "plain");
  assert.equal(parsed.body, body);
  assert.equal(parsed.profile.portrait, null);
  assert.equal(parsed.placeholderSlots.image, false);
  assert.equal(parsed.placeholderSlots.annotation, false);
});

test("template metadata marks only untouched exact seed slots", () => {
  const documentMeta = { id: "document", slots: { title: true, image: false, annotation: false } };
  const document = parseDocument("# Your cool title", { template: documentMeta });
  assert.deepEqual(document.template, documentMeta);
  assert.deepEqual(document.placeholderSlots, {
    title: true, image: false, annotation: false
  });
  assert.equal(document.presentation, "document");
  assert.equal(document.body, "# Your cool title");
  assert.equal(
    document.body.slice(document.placeholderRanges.title.textStart, document.placeholderRanges.title.textEnd),
    "Your cool title"
  );

  const profileMeta = { id: "profile", slots: { title: true, image: true, annotation: true } };
  const profile = parseDocument(
    "# Your cool title\n\n![](image-link-here)\n\n## Your cool annotation",
    { template: profileMeta }
  );
  assert.deepEqual(profile.placeholderSlots, {
    title: true, image: true, annotation: true
  });
  assert.equal(profile.presentation, "profile");
  assert.equal(profile.effectiveLayout, "profile");
  assert.equal(
    profile.body.slice(profile.placeholderRanges.image.start, profile.placeholderRanges.image.end),
    "![](image-link-here)"
  );
  assert.equal(
    profile.body.slice(profile.placeholderRanges.annotation.textStart, profile.placeholderRanges.annotation.textEnd),
    "Your cool annotation"
  );
});

test("editing or removing a slot source clears only that placeholder marker", () => {
  const profileMeta = { id: "profile", slots: { title: true, image: true, annotation: true } };
  const editedTitle = parseDocument(
    "# Real title\n\n![](image-link-here)\n\n## Your cool annotation",
    { template: profileMeta }
  );
  assert.deepEqual(editedTitle.placeholderSlots, {
    title: false, image: true, annotation: true
  });

  const replacedImage = parseDocument(
    "# Your cool title\n\n![](https://example.test/real.png)\n\n## Your cool annotation",
    { template: profileMeta }
  );
  assert.deepEqual(replacedImage.placeholderSlots, {
    title: true, image: false, annotation: true
  });

  const noAnnotation = parseDocument(
    "# Your cool title\n\n![](image-link-here)",
    { template: profileMeta }
  );
  assert.deepEqual(noAnnotation.placeholderSlots, {
    title: true, image: true, annotation: false
  });
});

test("notes without template metadata never get placeholders", () => {
  const body = "# Your cool title\n\n![](image-link-here)\n\n## Your cool annotation";
  const parsed = parseDocument(body);
  assert.equal(parsed.template, null);
  assert.deepEqual(parsed.placeholderSlots, {
    title: false, image: false, annotation: false
  });
  assert.deepEqual(parsed.placeholderRanges, {
    title: null, image: null, annotation: null
  });

  const clearedFlags = parseDocument(body, {
    template: { id: "profile", slots: { title: false, image: false, annotation: false } }
  });
  assert.deepEqual(clearedFlags.placeholderSlots, {
    title: false, image: false, annotation: false
  });
});

test("isOffsetInCodeOrComment handles fenced, indented, inline code and comments", () => {
  const body = "# A\n\n`inline`\n\n<!-- comment -->\n\n```\nfenced\n```";
  const parsed = parseDocument(body);
  const inline = body.indexOf("inline");
  const comment = body.indexOf("comment");
  const fenced = body.indexOf("fenced");
  assert.equal(isOffsetInCodeOrComment(parsed, inline), true);
  assert.equal(isOffsetInCodeOrComment(parsed, comment), true);
  assert.equal(isOffsetInCodeOrComment(parsed, fenced), true);
  assert.equal(isOffsetInCodeOrComment(parsed, body.indexOf("A")), false);
  assert.equal(isOffsetInCodeOrComment(parsed, -1), false);
  assert.equal(isOffsetInCodeOrComment(parsed, undefined), false);
});

test("inline code: exact-length runs skip unmatched runs on one line and across lines", () => {
  const lineCases = [
    ["`a``b`", [[0, 6]]],
    ["``a```b``", [[0, 9]]],
    ["```a`b`", [[4, 7]]],
    ["`a``b", []],
    ["```a```b`", [[0, 7]]]
  ];
  for (const [body, expected] of lineCases) {
    assert.deepEqual(parseDocument(body).codeRanges, expected, body);
  }

  const multiline = "`a\nb`";
  assert.deepEqual(parseDocument(multiline).codeRanges, [[0, multiline.length]]);

  const multilineImage = "`open\n![hidden](https://example.test/hidden.png)\n`";
  const parsed = parseDocument(multilineImage);
  assert.deepEqual(parsed.codeRanges, [[0, multilineImage.length]]);
  assert.deepEqual(parsed.imageSources, []);
});

test("comments ignore inline code spans on the same line but not across unmatched runs", () => {
  const inlineComment = parseDocument("`<!-- a -->` `open <!-- b -->");
  assert.deepEqual(
    inlineComment.commentRanges.map(([start, end]) => inlineComment.body.slice(start, end)),
    ["<!-- b -->"]
  );
  const multilineComment = parseDocument("`open\n<!-- kept -->\n`");
  assert.deepEqual(
    multilineComment.commentRanges.map(([start, end]) => multilineComment.body.slice(start, end)),
    ["<!-- kept -->"]
  );
});

test("mixed comments, fences, inline code, images and unmatched runs keep source semantics", () => {
  const body = [
    "# Ada",
    "",
    "Top ![top][pic].",
    "",
    "<!-- comment with `run and ![commented](https://example.test/comment.png) -->",
    "`inline ![inline](https://example.test/inline.png)`",
    "`unmatched open",
    "![multiline](https://example.test/multiline.png)",
    "`",
    "`code`![after](https://example.test/after.png)",
    "`` ```unmatched",
    "```md",
    "<!-- fenced comment -->",
    "![fenced](https://example.test/fenced.png)",
    "```",
    "![ref][pic]",
    "",
    "[pic]: https://example.test/ref.png"
  ].join("\n");
  const parsed = parseDocument(body);
  assert.equal(parsed.title.text, "Ada");
  assert.deepEqual(parsed.imageSources, [
    "https://example.test/ref.png",
    "https://example.test/after.png",
    "https://example.test/ref.png"
  ]);
  assert.equal(parsed.commentRanges.length, 1);
  assert.equal(
    body.slice(...parsed.commentRanges[0]),
    "<!-- comment with `run and ![commented](https://example.test/comment.png) -->"
  );
  assert.equal(parsed.codeRanges.length, 4);

  const inlineOffset = body.indexOf("inline ![inline]");
  const multilineOffset = body.indexOf("multiline");
  const afterOffset = body.indexOf("![after]");
  const commentOffset = body.indexOf("commented");
  const fencedOffset = body.indexOf("fenced");
  const refOffset = body.indexOf("![ref]");
  assert.equal(isOffsetInCodeOrComment(parsed, inlineOffset), true);
  assert.equal(isOffsetInCodeOrComment(parsed, multilineOffset), true);
  assert.equal(isOffsetInCodeOrComment(parsed, afterOffset - 1), true, "closing backtick is in code");
  assert.equal(isOffsetInCodeOrComment(parsed, afterOffset), false, "offset at range end is outside");
  assert.equal(isOffsetInCodeOrComment(parsed, commentOffset), true);
  assert.equal(isOffsetInCodeOrComment(parsed, fencedOffset), true);
  assert.equal(isOffsetInCodeOrComment(parsed, refOffset), false);
});

test("overlapping code and comment ranges still exclude images at exact boundaries", () => {
  const body = [
    "> ```",
    "> <!-- open",
    "> ```",
    "close --> ![shown][pic]",
    "",
    "[pic]: https://example.test/shown.png"
  ].join("\n");
  const parsed = parseDocument(body);
  assert.equal(parsed.codeRanges.length, 1);
  assert.equal(parsed.commentRanges.length, 1);
  assert.ok(parsed.commentRanges[0][0] < parsed.codeRanges[0][1], "ranges overlap");
  const shownOffset = body.indexOf("![shown]");
  assert.equal(shownOffset, parsed.commentRanges[0][1] + 1);
  assert.deepEqual(parsed.imageSources, ["https://example.test/shown.png"]);
  assert.equal(isOffsetInCodeOrComment(parsed, shownOffset), false);
  assert.equal(isOffsetInCodeOrComment(parsed, parsed.commentRanges[0][1] - 1), true);
  assert.equal(isOffsetInCodeOrComment(parsed, parsed.commentRanges[0][1]), false);
});

test("unmatched backtick runs scale linearly on one line and across lines", () => {
  const count = 1400;
  const backticks = length => "`".repeat(length);
  const distinctRuns = Array.from({ length: count }, (_, index) => (
    `${backticks(index + 1)}x`
  )).join("");
  const closingTail = backticks(count + 1);
  const singleLine = `${distinctRuns}${closingTail}a${closingTail}`;
  const single = parseDocument(singleLine);
  assert.equal(single.codeRanges.length, 1);
  assert.deepEqual(single.codeRanges[0], [
    singleLine.length - (closingTail.length * 2) - 1,
    singleLine.length
  ]);

  const multiline = [
    ...Array.from({ length: count }, (_, index) => `x${backticks(index + 1)}x`),
    `x${closingTail}`,
    "a",
    `x${closingTail}`
  ].join("\n");
  const multi = parseDocument(multiline);
  assert.equal(multi.codeRanges.length, 1);
  assert.deepEqual(multi.codeRanges[0], [
    multiline.indexOf(closingTail),
    multiline.lastIndexOf(closingTail) + closingTail.length
  ]);
});

test("protected range membership scales with many reference images and code ranges", () => {
  const count = 20000;
  const code = "`x` ".repeat(count);
  const refs = "![a][r] ".repeat(count);
  const body = `${code}\n\n${refs}\n\n[r]: https://example.test/i.png`;
  const parsed = parseDocument(body);
  assert.equal(parsed.codeRanges.length, count);
  assert.equal(parsed.imageSources.length, count);
  assert.equal(parsed.imageSources[0], "https://example.test/i.png");
  assert.equal(parsed.imageSources.at(-1), "https://example.test/i.png");
});
