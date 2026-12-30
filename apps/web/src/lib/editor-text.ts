import StarterKit from "@tiptap/starter-kit";
import Underline from "@tiptap/extension-underline";
import TiptapLink from "@tiptap/extension-link";

export function editorTextExtensions() {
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
