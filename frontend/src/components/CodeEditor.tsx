import React, { useMemo, useRef } from 'react';

const CONTROL_KW = new Set([
  'return', 'if', 'else', 'for', 'while', 'try', 'catch', 'finally',
  'throw', 'break', 'continue', 'await', 'async', 'switch', 'case', 'default',
]);

const DECL_KW = new Set([
  'const', 'let', 'var', 'function', 'new', 'typeof', 'instanceof',
  'in', 'of', 'true', 'false', 'null', 'undefined', 'this',
]);

const BUILTINS = new Set([
  'ctx', 'fetch', 'FormData', 'Blob', 'Headers', 'URL', 'URLSearchParams',
  'Buffer', 'Uint8Array', 'ArrayBuffer', 'TextEncoder', 'TextDecoder',
  'AbortSignal', 'JSON', 'Math', 'Date', 'Error', 'Promise', 'Array',
  'Number', 'String', 'Boolean', 'Object', 'Set', 'Map', 'console',
  'encodeURIComponent', 'decodeURIComponent',
]);

function highlightJs(code: string): React.ReactNode[] {
  const re = /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|`(?:\\[\s\S]|[^`\\])*`|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|\b\d+(?:\.\d+)?\b|\b[A-Za-z_$][A-Za-z0-9_$]*\b)/g;
  const out: React.ReactNode[] = [];
  let last = 0;
  let k = 0;
  let m: RegExpExecArray | null;

  while ((m = re.exec(code)) !== null) {
    if (m.index > last) out.push(<span key={k++} className="text-zinc-300">{code.slice(last, m.index)}</span>);
    const tok = m[0];
    let cls = 'text-zinc-200';

    if (tok.startsWith('//') || tok.startsWith('/*')) {
      cls = 'text-emerald-500/80 italic';
    } else if (tok.startsWith("'") || tok.startsWith('"') || tok.startsWith('`')) {
      cls = 'text-amber-300';
    } else if (/^\d/.test(tok)) {
      cls = 'text-lime-300';
    } else if (CONTROL_KW.has(tok)) {
      cls = 'text-fuchsia-400';
    } else if (DECL_KW.has(tok)) {
      cls = 'text-sky-400';
    } else if (BUILTINS.has(tok)) {
      cls = 'text-teal-300';
    } else {
      const rest = code.slice(re.lastIndex);
      if (/^\s*\(/.test(rest)) cls = 'text-yellow-200';
    }

    out.push(<span key={k++} className={cls}>{tok}</span>);
    last = re.lastIndex;
  }
  if (last < code.length) out.push(<span key={k++} className="text-zinc-300">{code.slice(last)}</span>);
  if (code.endsWith('\n') || code.length === 0) out.push(<span key={k++}> </span>);
  return out;
}

function highlightJson(code: string): React.ReactNode[] {
  const re = /("(?:\\.|[^"\\])*"\s*:|"(?:\\.|[^"\\])*"|\b(?:true|false|null)\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/g;
  const out: React.ReactNode[] = [];
  let last = 0;
  let k = 0;
  let m: RegExpExecArray | null;

  while ((m = re.exec(code)) !== null) {
    if (m.index > last) out.push(<span key={k++} className="text-zinc-400">{code.slice(last, m.index)}</span>);
    const tok = m[0];
    if (tok.startsWith('"') && tok.endsWith(':')) {
      const colonIdx = tok.lastIndexOf(':');
      out.push(<span key={k++} className="text-sky-300">{tok.slice(0, colonIdx)}</span>);
      out.push(<span key={k++} className="text-zinc-400">{tok.slice(colonIdx)}</span>);
    } else if (tok.startsWith('"')) {
      out.push(<span key={k++} className="text-amber-300">{tok}</span>);
    } else if (tok === 'true' || tok === 'false' || tok === 'null') {
      out.push(<span key={k++} className="text-sky-400">{tok}</span>);
    } else {
      out.push(<span key={k++} className="text-lime-300">{tok}</span>);
    }
    last = re.lastIndex;
  }
  if (last < code.length) out.push(<span key={k++} className="text-zinc-400">{code.slice(last)}</span>);
  if (code.endsWith('\n') || code.length === 0) out.push(<span key={k++}> </span>);
  return out;
}

export default function CodeEditor({
  value, onChange, lang = 'js', heightClass = 'h-80',
}: {
  value: string;
  onChange: (next: string) => void;
  lang?: 'js' | 'json';
  heightClass?: string;
}) {
  const preRef = useRef<HTMLPreElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);

  const linesCount = useMemo(() => Math.max(1, value.split('\n').length), [value]);
  const highlighted = useMemo(
    () => (lang === 'json' ? highlightJson(value) : highlightJs(value)),
    [value, lang]
  );

  const syncScroll = (ta: HTMLTextAreaElement) => {
    if (preRef.current) {
      preRef.current.scrollTop = ta.scrollTop;
      preRef.current.scrollLeft = ta.scrollLeft;
    }
    if (gutterRef.current) {
      gutterRef.current.scrollTop = ta.scrollTop;
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== 'Tab') return;
    e.preventDefault();
    const ta = e.currentTarget;
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    const next = value.slice(0, start) + '  ' + value.slice(end);
    onChange(next);
    requestAnimationFrame(() => {
      ta.selectionStart = ta.selectionEnd = start + 2;
    });
  };

  return (
    <div className={`relative flex rounded-xl border border-zinc-800 bg-[#0d0d11] overflow-hidden font-mono text-[12px] leading-[20px] ${heightClass}`}>
      <div
        ref={gutterRef}
        aria-hidden="true"
        className="py-3 px-2.5 text-right select-none text-zinc-600 bg-[#09090d] border-r border-zinc-800/80 overflow-hidden shrink-0 min-w-[40px]"
      >
        {Array.from({ length: linesCount }, (_, i) => (
          <div key={i} className="h-[20px] leading-[20px]">{i + 1}</div>
        ))}
        <div className="h-[20px]" />
      </div>

      <div className="relative flex-1 overflow-hidden">
        <pre
          ref={preRef}
          aria-hidden="true"
          className="m-0 p-3 pb-8 pr-8 font-mono text-[12px] leading-[20px] whitespace-pre overflow-hidden pointer-events-none select-none h-full w-full"
        >
          {highlighted}
        </pre>
        <textarea
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onScroll={(e) => syncScroll(e.currentTarget)}
          onKeyDown={handleKeyDown}
          wrap="off"
          spellCheck={false}
          autoCapitalize="off"
          autoCorrect="off"
          className="absolute inset-0 w-full h-full m-0 p-3 font-mono text-[12px] leading-[20px] whitespace-pre overflow-auto bg-transparent text-transparent caret-white resize-none outline-none selection:bg-blue-500/35"
        />
      </div>
    </div>
  );
}