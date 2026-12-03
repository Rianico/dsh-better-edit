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
