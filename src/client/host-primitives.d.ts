// Ref: https://registry.npmjs.org/@deepseek-ai/dsh-client-ui-primitives/-/dsh-client-ui-primitives-0.2.1-rc.2.tgz — sha256 576dc4a46ed55db70ae45b4b956e0d886a5700da32aeaed5bafb478f043f59ff; DisclosureRow, PathLabel, Tooltip and IconEditOutlineRegular are runtime exports of lib/index.js, and Tooltip's prop surface below is lib/types/Tooltip.d.ts.
declare module "@deepseek-ai/dsh-client-ui-primitives" {
  export interface CodeToolbarLabels {
    codeLabel: string;
    wrapLabel: string;
    unwrapLabel: string;
  }

  export interface DisclosureRowProps {
    icon: import("react").ReactNode;
    title: string;
    open: boolean;
    expandable: boolean;
    onToggle: () => void;
    running?: boolean;
    expandOnRowClick?: boolean;
    previewChevron?: boolean;
    keepContentWhenOpen?: boolean;
    collapsedContent?: import("react").ReactNode;
    headerAccessory?: import("react").ReactNode;
    children?: import("react").ReactNode;
    className?: string;
    rowClassName?: string;
    contentClassName?: string;
    contentLayoutClassName?: string;
    leadingClassName?: string;
    chevronClassName?: string;
    titleClassName?: string;
  }

  export function DisclosureRow(props: DisclosureRowProps): import("react").ReactElement;

  export type TooltipSide = "right" | "bottom" | "top";

  export interface TooltipProps {
    label: string | (() => string);
    shortcutKeys?: readonly string[];
    side?: TooltipSide;
    align?: "center" | "end";
    delayMs?: number;
    focusDelayMs?: number;
    gap?: number;
    disabled?: boolean;
    portal?: boolean;
    maxWidth?: number;
    openOnClick?: boolean;
    children: import("react").ReactElement;
  }

  export function Tooltip(props: TooltipProps): import("react").ReactElement;

  export function PathLabel(props: {
    path: string;
    className?: string;
  }): import("react").ReactElement;
  export function IconEditOutlineRegular(props: { size?: number }): import("react").ReactElement;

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
