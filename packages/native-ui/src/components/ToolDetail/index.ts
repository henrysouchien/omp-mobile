export { ToolDetail, type ToolDetailProps } from "./ToolDetail";
export { DetailSection, Fact, FactRow, MonoBlock, Notice, type MonoBlockProps, type NoticeTone } from "./primitives";
export {
  buildDiffRows,
  buildFileTree,
  countChanges,
  parseUnifiedDiff,
  splitByRanges,
  wordDiffRanges,
  type DiffChange,
  type DiffRange,
  type DiffRow,
  type DiffViewFile,
  type FileStat,
  type FileTreeNode,
} from "./model";
