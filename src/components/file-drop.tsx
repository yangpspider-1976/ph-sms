"use client";

import { useEffect, useRef, useState, type ChangeEvent } from "react";
import { IconCheckCircle, IconFile } from "./icons";
import { cx } from "./ui";
import { useLocale, useT } from "@/i18n/client";
import { formatFileSize } from "@/i18n/format";

/**
 * File picker drawn as a drop zone.
 *
 * The real `<input type="file">` is stretched invisibly over the whole box
 * rather than hidden. That keeps everything the browser already does for one: a
 * click anywhere opens the picker, a file dropped on the box is taken,
 * `required` is enforced and the form submits the file. Hiding it (`sr-only`)
 * loses the drop, so "Drop your CSV here" opened the file in the browser
 * instead; showing it leaves the browser's own "Choose File — No file chosen"
 * sitting beside the styled box, in the browser's language rather than ours.
 *
 * `row` is a compact strip for a form; `stack` is a tall centred target.
 */
export function FileDrop({
  id,
  name,
  accept,
  required,
  multiple,
  title,
  hint,
  layout = "row",
  keepSelection = true,
  onFile,
}: {
  id: string;
  name?: string;
  accept?: string;
  required?: boolean;
  /** Takes several files at once. The form submits them all under `name`. */
  multiple?: boolean;
  /** The visible label, and the input's accessible name. */
  title: string;
  hint?: string;
  layout?: "row" | "stack";
  /**
   * Whether the box holds on to the chosen file and shows it, as a form field
   * does. Pass false when the caller reads the file straight away and shows the
   * result itself.
   */
  keepSelection?: boolean;
  onFile?: (file: File | undefined) => void;
}) {
  const t = useT();
  const { locale } = useLocale();
  const input = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState<File[]>([]);
  const [dragging, setDragging] = useState(false);

  // A form reset empties the input without firing `change`.
  useEffect(() => {
    const form = input.current?.form;
    if (!form) return;
    const clear = () => setChosen([]);
    form.addEventListener("reset", clear);
    return () => form.removeEventListener("reset", clear);
  }, []);

  function changed(event: ChangeEvent<HTMLInputElement>) {
    const files = [...(event.target.files ?? [])];
    onFile?.(files[0]);
    if (keepSelection) {
      setChosen(files);
    } else {
      // Otherwise picking the same file twice in a row fires nothing.
      event.target.value = "";
    }
  }

  const names = chosen.map((file) => file.name).join(", ");
  const detail =
    chosen.length > 0
      ? {
          files: chosen.length === 1 ? names : t.components.fileDrop.several(chosen.length, names),
          size: formatFileSize(chosen.reduce((sum, file) => sum + file.size, 0), locale),
        }
      : null;
  const describedBy = detail || hint ? `${id}-detail` : undefined;
  const action = detail ? t.components.fileDrop.change : t.components.fileDrop.browse;

  return (
    <div
      onDragEnter={() => setDragging(true)}
      onDragOver={() => setDragging(true)}
      onDragLeave={() => setDragging(false)}
      onDrop={() => setDragging(false)}
      className={cx(
        "relative border border-dashed transition-colors",
        // The focus ring belongs to the box: the input that has focus is invisible.
        "has-focus-visible:border-brand-500 has-focus-visible:shadow-[0_0_0_3px_var(--color-brand-100)]",
        dragging
          ? "border-brand-500 bg-brand-50"
          : "border-brand-200 bg-brand-50/40 hover:border-brand-300 hover:bg-brand-50",
        layout === "row" ? "flex flex-wrap items-center gap-3 px-4 py-4" : "px-4 py-10 text-center",
      )}
    >
      {layout === "row" ? (
        <>
          <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-white text-muted">
            {detail ? <IconCheckCircle size={20} className="text-success-fg" /> : <IconFile size={20} />}
          </span>
          {/* Narrow enough to stay beside the icon on a phone; the button wraps. */}
          <span className="min-w-0 flex-1 basis-40">
            <label htmlFor={id} className="block text-[13.5px] font-semibold text-ink">
              {title}
            </label>
            <Detail id={describedBy} detail={detail} hint={hint} />
          </span>
          <span
            aria-hidden="true"
            className="border border-line-strong bg-white px-3 py-1.5 text-[13px] text-ink"
          >
            {action}
          </span>
        </>
      ) : (
        <>
          <span className="mx-auto mb-2 flex h-9 w-9 items-center justify-center text-muted">
            {detail ? <IconCheckCircle size={26} className="text-success-fg" /> : <IconFile size={26} />}
          </span>
          <label htmlFor={id} className="block text-[13.5px] text-body">
            {title}
          </label>
          <Detail id={describedBy} detail={detail} hint={hint} />
          <span aria-hidden="true" className="mt-1 block text-[13px] text-muted">
            {t.components.fileDrop.or}
          </span>
          <span
            aria-hidden="true"
            className="mt-2 inline-flex items-center justify-center bg-brand-600 px-4 py-2 text-[13px] text-white"
          >
            {action}
          </span>
        </>
      )}

      <input
        ref={input}
        id={id}
        name={name}
        type="file"
        accept={accept}
        required={required}
        multiple={multiple}
        aria-describedby={describedBy}
        // An empty title stops the browser's own "No file chosen" tooltip.
        title=""
        onChange={changed}
        className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
      />
    </div>
  );
}

function Detail({
  id,
  detail,
  hint,
}: {
  id: string | undefined;
  detail: { files: string; size: string } | null;
  hint: string | undefined;
}) {
  if (detail) {
    return (
      <span id={id} className="block truncate text-[12.5px] text-body">
        <span className="font-semibold text-ink">{detail.files}</span> · {detail.size}
      </span>
    );
  }
  return hint ? (
    <span id={id} className="block text-[12.5px] text-muted">
      {hint}
    </span>
  ) : null;
}
