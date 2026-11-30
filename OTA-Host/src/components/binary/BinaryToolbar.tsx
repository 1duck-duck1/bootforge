import { useEffect, useState } from "react";
import {
  ChevronDown,
  ChevronUp,
  FolderOpen,
  Loader2,
  RotateCcw,
  Save,
  SaveAll,
  Search,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Tooltip } from "@/components/ui/tooltip";
import { useBinaryStore, type SearchMode } from "@/stores/binaryStore";
import { useLogStore } from "@/stores/logStore";
import { formatOffset, parseOffset } from "@/lib/binaryStructure";
import { patchedPath, pickBinaryFile, pickBinarySavePath } from "@/lib/binaryDialog";
import { cn } from "@/lib/utils";

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

export function BinaryToolbar() {
  const path = useBinaryStore((s) => s.path);
  const info = useBinaryStore((s) => s.info);
  const loading = useBinaryStore((s) => s.loading);
  const saving = useBinaryStore((s) => s.saving);
  const error = useBinaryStore((s) => s.error);
  const editCount = useBinaryStore((s) => s.editCount);
  const search = useBinaryStore((s) => s.search);
  const open = useBinaryStore((s) => s.open);
  const close = useBinaryStore((s) => s.close);
  const save = useBinaryStore((s) => s.save);
  const setCaret = useBinaryStore((s) => s.setCaret);
  const runSearch = useBinaryStore((s) => s.runSearch);
  const stepSearch = useBinaryStore((s) => s.stepSearch);
  const revertAll = useBinaryStore((s) => s.revertAll);
  const addLog = useLogStore((s) => s.addLog);

  const [gotoText, setGotoText] = useState("");
  const [searchText, setSearchText] = useState("");
  const [searchMode, setSearchMode] = useState<SearchMode>("hex");

  // 关闭文件后清空工具栏里残留的跳转/搜索输入
  useEffect(() => {
    if (!path) {
      setGotoText("");
      setSearchText("");
    }
  }, [path]);

  const pickOpen = async () => {
    const file = await pickBinaryFile();
    if (file) void open(file);
  };

  const doClose = () => {
    if (!path) return;
    if (
      editCount > 0 &&
      !window.confirm(`当前有 ${editCount} 处未保存修改，关闭后将丢失，确定继续？`)
    ) {
      return;
    }
    close();
  };

  const doGoto = () => {
    const parsed = parseOffset(gotoText);
    if (parsed === null) {
      addLog("warn", "偏移格式无效，请输入 0x1A0 或 416");
      return;
    }
    if (!info || parsed >= info.size) {
      addLog("warn", `偏移超出文件范围（最大 ${formatOffset((info?.size ?? 1) - 1)}）`);
      return;
    }
    setCaret(parsed);
    setGotoText("");
  };

  const doSearch = () => {
    void runSearch(searchText, searchMode);
  };

  const doSave = async (saveAs: boolean) => {
    if (!path) return;
    let target = path;
    if (saveAs) {
      const picked = await pickBinarySavePath(patchedPath(path));
      if (!picked) return;
      target = picked;
    }
    await save(target);
  };

  const resultLabel = search.running
    ? ""
    : search.results.length > 0
      ? `${search.index + 1}/${search.results.length}`
      : search.pattern
        ? "无匹配"
        : "";

  return (
    <div className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-1 gap-y-1 border-b border-border/70 bg-muted/30 px-2 py-1">
      <Tooltip label="打开二进制文件">
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8 shrink-0"
          disabled={loading}
          onClick={() => void pickOpen()}
        >
          {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <FolderOpen className="h-4 w-4" />}
        </Button>
      </Tooltip>

      <Tooltip label="清除当前文件（不影响磁盘文件）">
        <Button
          variant="ghost"
          size="icon"
          className="h-8 w-8 shrink-0"
          disabled={!path || loading}
          onClick={doClose}
        >
          <X className="h-4 w-4" />
        </Button>
      </Tooltip>

      <span
        className="terminal-font min-w-0 max-w-[130px] shrink truncate text-xs min-[1350px]:max-w-[200px]"
        title={path ?? "未打开文件"}
      >
        {path ? fileName(path) : "未打开文件"}
      </span>

      {editCount > 0 && (
        <span
          className="shrink-0 whitespace-nowrap rounded bg-primary/15 px-1 py-0.5 text-[10px] font-medium text-primary"
          title={`${editCount} 处未保存修改`}
        >
          ● {editCount}
        </span>
      )}

      <span className="mx-1 h-5 w-px shrink-0 bg-border" />

      {/* 保存操作固定在第一行右侧；窄屏时搜索组整体换到下一行 */}
      <div className="order-1 ml-auto flex shrink-0 items-center gap-1 min-[1150px]:order-10">
        <Tooltip label="丢弃全部修改">
          <Button
            variant="ghost"
            size="icon"
            className="h-7 w-7"
            disabled={editCount === 0}
            onClick={revertAll}
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </Button>
        </Tooltip>
        <Tooltip label="保存（自动生成 .bak 备份）">
          <Button
            variant="outline"
            size="sm"
            className="h-8 px-2"
            disabled={!path || saving}
            onClick={() => void doSave(false)}
          >
            {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
            <span className="hidden min-[1500px]:inline">保存</span>
          </Button>
        </Tooltip>
        <Tooltip label="另存为">
          <Button
            variant="outline"
            size="sm"
            className="h-8 px-2"
            disabled={!path || saving}
            onClick={() => void doSave(true)}
          >
            <SaveAll className="h-3.5 w-3.5" />
            <span className="hidden min-[1500px]:inline">另存</span>
          </Button>
        </Tooltip>
      </div>

      <div className="order-2 flex w-full min-w-0 items-center gap-1 min-[1150px]:order-none min-[1150px]:w-auto min-[1150px]:flex-1">
        <Input
          value={gotoText}
          onChange={(event) => setGotoText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") doGoto();
          }}
          placeholder="跳转 0x0"
          spellCheck={false}
          className="terminal-font h-8 w-[88px] shrink-0 text-xs"
        />

        <Input
          value={searchText}
          onChange={(event) => setSearchText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") doSearch();
          }}
          placeholder={searchMode === "hex" ? "搜索 HEX，如 DE AD" : "搜索 ASCII"}
          spellCheck={false}
          className="h-8 min-w-[108px] max-w-[220px] flex-1 basis-[120px] text-xs"
        />

        <div className="flex shrink-0 items-center overflow-hidden rounded-md border border-input">
          {(["hex", "ascii"] as const).map((mode) => (
            <button
              key={mode}
              type="button"
              onClick={() => setSearchMode(mode)}
              className={cn(
                "h-7 px-1.5 text-[10px] font-medium uppercase transition-colors",
                searchMode === mode
                  ? "bg-primary text-primary-foreground"
                  : "text-muted-foreground hover:bg-accent"
              )}
            >
              {mode}
            </button>
          ))}
        </div>

        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          disabled={search.running || !path}
          onClick={doSearch}
        >
          {search.running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Search className="h-3.5 w-3.5" />}
        </Button>

        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          disabled={search.results.length === 0}
          onClick={() => stepSearch(-1)}
        >
          <ChevronUp className="h-3.5 w-3.5" />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          className="h-7 w-7 shrink-0"
          disabled={search.results.length === 0}
          onClick={() => stepSearch(1)}
        >
          <ChevronDown className="h-3.5 w-3.5" />
        </Button>
        <span className="hidden w-10 shrink-0 whitespace-nowrap text-[10px] text-muted-foreground min-[1250px]:inline">
          {resultLabel}
        </span>

        {(search.error || error) && (
          <span
            className="hidden max-w-[160px] shrink-0 truncate text-[10px] text-destructive min-[1500px]:inline"
            title={search.error ?? error ?? ""}
          >
            {search.error ?? error}
          </span>
        )}
      </div>
    </div>
  );
}
