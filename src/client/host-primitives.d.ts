declare module "@deepseek-ai/dsh-client-ui-primitives" {
  export interface CodeToolbarLabels {
    codeLabel: string;
    wrapLabel: string;
    unwrapLabel: string;
  }

  export interface DiffHunk {
    path: string;
    oldText: string | null;
    newText: string;
  }

  export interface DiffBlockLabels extends CodeToolbarLabels {
    copy: string;
    copied: string;
    collapseAria: string;
    expandAria: (hidden: number) => string;
    collapse: string;
    expand: (hidden: number) => string;
  }

  export interface DiffBlockProps {
    diffs: DiffHunk[];
    labels: DiffBlockLabels;
    maxLines?: number;
    className?: string;
  }

  export function DiffBlock(props: DiffBlockProps): import("react").ReactElement | null;

  export function diffTotals(diffs: DiffHunk[]): { added: number; removed: number };

  export interface ReadBlockLine {
    number: number;
    text: string;
  }

  export interface ReadBlockLabels extends CodeToolbarLabels {
    window: (shown: number, total: number) => string;
    copy: string;
    copied: string;
    collapseAria: string;
    expandAria: (hidden: number) => string;
    collapse: string;
    expand: (hidden: number) => string;
  }

  export interface ReadBlockProps {
    label?: string;
    lines: readonly ReadBlockLine[];
    labels: ReadBlockLabels;
    totalLines: number;
    lang?: string;
    maxLines?: number;
    className?: string;
  }

  export function ReadBlock(props: ReadBlockProps): import("react").ReactElement;
}
