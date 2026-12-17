import {
  Bold,
  CaseSensitive,
  Check,
  Code,
  GalleryVertical,
  History,
  ImagePlus,
  Italic,
  List,
  ListOrdered,
  LoaderCircle,
  Lock,
  LockOpen,
  Maximize2,
  MessageSquareMore,
  Minimize2,
  Redo2,
  Save,
  SquareCode,
  Strikethrough,
  TextQuote,
  Undo2,
  type LucideIcon,
  type LucideProps,
} from 'lucide-react';

export type ToolbarIconProps = LucideProps;

/**
 * 笔记工具栏统一使用全局 Lucide 图标体系，并收紧到一致的 15px / 1.75 线宽，
 * 与侧栏、标题栏等页面其它图标保持同一几何语言，同时避免默认 2px 线宽在小尺寸下显得粗重。
 */
function wrapToolbarIcon(Icon: LucideIcon, defaultClassName?: string) {
  return function ToolbarIcon({
    size = 15,
    strokeWidth = 1.75,
    className,
    ...rest
  }: ToolbarIconProps) {
    const mergedClass = [defaultClassName, className].filter(Boolean).join(' ') || undefined;
    return <Icon size={size} strokeWidth={strokeWidth} aria-hidden="true" className={mergedClass} {...rest} />;
  };
}

export const FormatToggleIcon = wrapToolbarIcon(CaseSensitive);
export const BoldIcon = wrapToolbarIcon(Bold);
export const ItalicIcon = wrapToolbarIcon(Italic);
export const StrikeIcon = wrapToolbarIcon(Strikethrough);
export const InlineCodeIcon = wrapToolbarIcon(Code);
export const CodeBlockIcon = wrapToolbarIcon(SquareCode);
export const BulletListIcon = wrapToolbarIcon(List);
export const OrderedListIcon = wrapToolbarIcon(ListOrdered);
export const BlockquoteIcon = wrapToolbarIcon(TextQuote);
export const ImageAddIcon = wrapToolbarIcon(ImagePlus);
export const BlocksLayoutIcon = wrapToolbarIcon(GalleryVertical);
export const UndoIcon = wrapToolbarIcon(Undo2);
export const RedoIcon = wrapToolbarIcon(Redo2);
export const LockClosedIcon = wrapToolbarIcon(Lock);
export const LockUnlockedIcon = wrapToolbarIcon(LockOpen);
export const CompanionChatIcon = wrapToolbarIcon(MessageSquareMore);
export const HistoryClockIcon = wrapToolbarIcon(History);
export const SaveDiskIcon = wrapToolbarIcon(Save);
export const SavedTickIcon = wrapToolbarIcon(Check);
export const SavingSpinnerIcon = wrapToolbarIcon(LoaderCircle, 'spin');
export const FocusExpandIcon = wrapToolbarIcon(Maximize2);
export const FocusShrinkIcon = wrapToolbarIcon(Minimize2);
