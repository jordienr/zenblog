import { getSchema } from "@tiptap/core";

import { z } from "zod";
import StarterKit from "@tiptap/starter-kit";
import Underline from "@tiptap/extension-underline";
import TiptapLink from "@tiptap/extension-link";

function editorTextExtensions() {
  return [
    StarterKit.configure({ heading: { levels: [2, 3, 4, 5, 6] } }),
    TiptapLink.configure({
      openOnClick: false,
      HTMLAttributes: { target: "_blank", rel: "noopener noreferrer" },
      linkOnPaste: true,
    }),
    Underline,
  ];
}

const extensions = editorTextExtensions();
const schema = getSchema(extensions);
const empty = z.object({}).strict();
const attributes = {
  heading: z.object({ level: z.number().int().min(2).max(6) }).strict(),
  orderedList: z
    .object({
      start: z.number().int().min(1).max(1000000).optional(),
      type: z.null().optional(),
    })
    .strict(),
  codeBlock: z
    .object({
      language: z
        .string()
        .regex(/^[\w+-]{1,40}$/)
        .nullish(),
    })
    .strict(),
  link: z
    .object({
      href: z
        .string()
        .url()
        .max(2048)
        .regex(/^https?:\/\/[^\s"'<>\\]+$/i),
      target: z.literal("_blank").optional(),
      rel: z.literal("noopener noreferrer").optional(),
      class: z.null().optional(),
      title: z.null().optional(),
    })
    .strict(),
};
const mark = z
  .object({
    type: z.enum(["bold", "italic", "strike", "underline", "code", "link"]),
    attrs: z.unknown().optional(),
  })
  .strict();
const node = z
  .object({
    type: z.enum([
      "doc",
      "paragraph",
      "text",
      "heading",
      "bulletList",
      "orderedList",
      "listItem",
      "blockquote",
      "hardBreak",
      "horizontalRule",
      "codeBlock",
    ]),
    attrs: z.unknown().optional(),
    marks: z.array(mark).max(6).optional(),
    text: z.string().min(1).optional(),
    content: z.array(z.unknown()).optional(),
  })
  .strict();

// Validate before ProseMirror deserialization. Its parser can silently drop
// unsupported fields. Only inline text links are allowed; no fetch or embeds.
export function canonicalDocument(raw: unknown) {
  let remaining = 4000;
  function validate(value: unknown, depth: number) {
    if (depth > 32 || --remaining < 0) throw Error();
    const n = node.parse(value);
    if (
      (depth === 0) !== (n.type === "doc") ||
      (n.type === "text") !== (n.text !== undefined) ||
      (n.type === "text" && n.content !== undefined)
    )
      throw Error();
    const spec = attributes[n.type as keyof typeof attributes] ?? empty;
    spec.parse(n.attrs === undefined ? {} : n.attrs);
    for (const m of n.marks ?? [])
      (m.type === "link" ? attributes.link : empty).parse(
        m.attrs === undefined ? {} : m.attrs
      );
    for (const child of n.content ?? []) validate(child, depth + 1);
  }
  validate(raw, 0);
  const doc = schema.nodeFromJSON(raw);
  doc.check();
  const content = doc.toJSON();
  return { content };
}
