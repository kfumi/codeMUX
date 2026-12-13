// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Streamdown } from 'streamdown';

import { useSidePanelStore } from '@/stores/sidePanelStore';
import { useProjectStore } from '@/stores/projectStore';
import { usePreviewStore } from '@/stores/previewStore';
import {
  CODEMUX_FILE_PREVIEW_REHYPE_PLUGINS,
  CODEMUX_MARKDOWN_REHYPE_PLUGINS,
  CodeMuxMarkdownLink,
  normalizeLocalMarkdownHref,
  parsePlainFileReferences,
} from './markdown-link';

const readFile = vi.fn();
const openExternal = vi.fn();

vi.mock('@/lib/facades/daemon-facade', () => ({
  daemonFacade: {
    workspace: {
      read: (...args: unknown[]) => readFile(...args),
      write: vi.fn(),
    },
  },
}));

vi.mock('@/lib/facades/shell-facade', () => ({
  shellFacade: {
    openExternal: (...args: unknown[]) => openExternal(...args),
  },
}));

describe('normalizeLocalMarkdownHref', () => {
  it('recognizes Windows drive paths that Streamdown treats as protocol URLs', () => {
    expect(normalizeLocalMarkdownHref('D:/project/ai-code/codeMUX/docs/spec.md')).toBe(
      'D:/project/ai-code/codeMUX/docs/spec.md',
    );
  });

  it('strips trailing line numbers from local file links without stripping Windows drive letters', () => {
    expect(normalizeLocalMarkdownHref('D:/project/ai-code/codeMUX/src/App.tsx:359')).toBe(
      'D:/project/ai-code/codeMUX/src/App.tsx',
    );
    expect(normalizeLocalMarkdownHref('D:/project/ai-code/codeMUX/src/App.tsx:359:12')).toBe(
      'D:/project/ai-code/codeMUX/src/App.tsx',
    );
    expect(normalizeLocalMarkdownHref('src/App.tsx#L359')).toBe('src/App.tsx');
    expect(normalizeLocalMarkdownHref('src/App.tsx:66-96')).toBe('src/App.tsx');
  });

  it('does not treat web links as local files', () => {
    expect(normalizeLocalMarkdownHref('https://example.com/docs/spec.md')).toBeNull();
  });
});

describe('parsePlainFileReferences', () => {
  it('parses relative paths (including non-ASCII segments) for later link resolution', () => {
    expect(parsePlainFileReferences('请查看 src/components/App.tsx:120:8。')).toMatchObject([
      {
        label: 'src/components/App.tsx:120:8',
        path: 'src/components/App.tsx:120:8',
      },
    ]);
    expect(
      parsePlainFileReferences(
        '调研完成，文档已写入：lnwlcsMicroServiceUniApp\\docs\\research\\企宽竣工FTTO与AC-AP-企业路由器设备组件调研.md',
      ),
    ).toMatchObject([
      {
        label: 'lnwlcsMicroServiceUniApp\\docs\\research\\企宽竣工FTTO与AC-AP-企业路由器设备组件调研.md',
        path: 'lnwlcsMicroServiceUniApp\\docs\\research\\企宽竣工FTTO与AC-AP-企业路由器设备组件调研.md',
      },
    ]);
  });

  it('recognizes absolute paths with the human-readable line format', () => {
    expect(parsePlainFileReferences('修复见 D:/project/codeMUX/CodeMuxThread.tsx (line 1007)。')).toMatchObject([
      {
        label: 'D:/project/codeMUX/CodeMuxThread.tsx (line 1007)',
        path: 'D:/project/codeMUX/CodeMuxThread.tsx:1007',
      },
    ]);
  });

  it('recognizes absolute line ranges and preserves them as link metadata', () => {
    expect(parsePlainFileReferences('查看 D:/project/codeMUX/types.rs:66-96 和 D:/project/codeMUX/builtins.rs:4-18。')).toMatchObject([
      {
        label: 'D:/project/codeMUX/types.rs:66-96',
        path: 'D:/project/codeMUX/types.rs:66-96',
      },
      {
        label: 'D:/project/codeMUX/builtins.rs:4-18',
        path: 'D:/project/codeMUX/builtins.rs:4-18',
      },
    ]);
  });

  it('does not turn web URLs into local file references', () => {
    expect(parsePlainFileReferences('参考 https://example.com/src/App.tsx:20。')).toEqual([]);
  });

  it('removes Chinese punctuation and ignores directory-only Windows paths', () => {
    expect(parsePlainFileReferences('文件 D:\\project\\codeMUX\\src\\schema.rs：用于数据库。')).toEqual([
      {
        start: 3,
        end: 35,
        label: 'D:\\project\\codeMUX\\src\\schema.rs',
        path: 'D:\\project\\codeMUX\\src\\schema.rs',
      },
    ]);
    expect(parsePlainFileReferences('目录 D:\\project\\codeMUX\\src\\：后续说明')).toEqual([]);
  });
});

describe('CodeMuxMarkdownLink', () => {
  beforeEach(() => {
    readFile.mockReset();
    openExternal.mockReset();
    useSidePanelStore.getState().reset();
    usePreviewStore.setState({ treeRoot: null, treeRootPath: null, projectPath: null });
    useProjectStore.setState({
      projects: [{
        id: 'project-1',
        name: 'codeMUX',
        roots: [{ path: 'D:/project/ai-code/codeMUX', position: 0, isPrimary: true }],
        created_at: '2026-07-03T00:00:00.000Z',
        updated_at: '2026-07-03T00:00:00.000Z',
      }],
      activeProjectId: 'project-1',
    });
  });

  it('opens a clicked local markdown file in the editable file tab', async () => {
    readFile.mockResolvedValue('# 设计文档\n\n- 已渲染');

    render(
      <CodeMuxMarkdownLink href="D:/project/ai-code/codeMUX/docs/superpowers/specs/2026-07-03-git-branch-management-design.md">
        2026-07-03-git-branch-management-design.md
      </CodeMuxMarkdownLink>,
    );

    fireEvent.click(screen.getByRole('link', { name: '2026-07-03-git-branch-management-design.md' }));

    await waitFor(() => {
      expect(useSidePanelStore.getState()).toMatchObject({
        isOpen: true,
        tabs: [
          expect.objectContaining({
            kind: 'file',
            filePath: 'D:/project/ai-code/codeMUX/docs/superpowers/specs/2026-07-03-git-branch-management-design.md',
            fileContent: '# 设计文档\n\n- 已渲染',
          }),
        ],
      });
    });

    expect(readFile).toHaveBeenCalledWith(
      'D:/project/ai-code/codeMUX/docs/superpowers/specs/2026-07-03-git-branch-management-design.md',
      'D:/project/ai-code/codeMUX',
    );
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('opens a clicked local file link with a line suffix by reading the file path only', async () => {
    readFile.mockResolvedValue('export function App() {}');

    render(
      <CodeMuxMarkdownLink href="D:/project/ai-code/codeMUX/src/App.tsx:359">
        App.tsx:359
      </CodeMuxMarkdownLink>,
    );

    fireEvent.click(screen.getByRole('link', { name: 'App.tsx:359' }));

    await waitFor(() => {
      expect(readFile).toHaveBeenCalledWith(
        'D:/project/ai-code/codeMUX/src/App.tsx',
        'D:/project/ai-code/codeMUX',
      );
    });
  });

  it('strips line ranges before reading a local file link', async () => {
    readFile.mockResolvedValue('pub fn example() {}');

    render(
      <CodeMuxMarkdownLink href="D:/project/ai-code/codeMUX/src/types.rs:66-96">
        types.rs:66-96
      </CodeMuxMarkdownLink>,
    );

    fireEvent.click(screen.getByRole('link', { name: 'types.rs:66-96' }));

    await waitFor(() => {
      expect(readFile).toHaveBeenCalledWith(
        'D:/project/ai-code/codeMUX/src/types.rs',
        'D:/project/ai-code/codeMUX',
      );
    });
  });

  it('keeps the file link baseline-aligned with surrounding prose instead of riding the icon baseline', () => {
    render(
      <CodeMuxMarkdownLink href="D:/project/ai-code/codeMUX/src/components/agent/TodoToolList.tsx">
        TodoToolList.tsx
      </CodeMuxMarkdownLink>,
    );

    const link = screen.getByRole('link', { name: 'TodoToolList.tsx' });

    // `inline-flex` 会把整块链接的基线取成第一个 flex item（替换元素图标）的下边距，
    // 比正文基线高，文件名因此整体偏上。必须是 inline-block（基线=最后一行文字基线）。
    expect(link.className.split(/\s+/)).toContain('inline-block');
    expect(link.className.split(/\s+/)).not.toContain('inline-flex');

    // 图标必须显式 `inline-block`：Preflight 的 `svg { display: block }` 会让它
    // 在 `inline-block` 锚点里独占一行（"图标飘到上一行"）；`align-middle` 让它按 x 高度中线居中。
    const icon = link.querySelector('svg');
    const iconClasses = icon?.getAttribute('class')?.split(/\s+/) ?? [];
    expect(iconClasses).toContain('inline-block');
    expect(iconClasses).toContain('align-middle');
  });

  it('keeps external links opening through the shell bridge', async () => {
    openExternal.mockResolvedValue(undefined);
    render(<CodeMuxMarkdownLink href="https://example.com/docs">外部文档</CodeMuxMarkdownLink>);

    fireEvent.click(screen.getByRole('link', { name: '外部文档' }));

    expect(openExternal).toHaveBeenCalledWith('https://example.com/docs');
    expect(readFile).not.toHaveBeenCalled();
  });

  it('keeps Streamdown-rendered Windows file links clickable after sanitize runs', async () => {
    readFile.mockResolvedValue('# Streamdown 文件\n\n已打开。');

    render(
      <Streamdown
        mode="static"
        components={{ a: CodeMuxMarkdownLink }}
        rehypePlugins={CODEMUX_MARKDOWN_REHYPE_PLUGINS}
        linkSafety={{ enabled: false }}
      >
        {'[设计文档](D:/project/ai-code/codeMUX/docs/design.md)'}
      </Streamdown>,
    );

    fireEvent.click(screen.getByRole('link', { name: 'design.md' }));

    await waitFor(() => {
      expect(useSidePanelStore.getState().tabs[0]).toMatchObject({
        kind: 'file',
        filePath: 'D:/project/ai-code/codeMUX/docs/design.md',
        fileContent: '# Streamdown 文件\n\n已打开。',
      });
    });
  });

  it('renders plain file paths in Streamdown as clickable file links', async () => {
    readFile.mockResolvedValue('export function App() {}');

    const { container } = render(
      <Streamdown
        mode="static"
        components={{ a: CodeMuxMarkdownLink }}
        rehypePlugins={CODEMUX_MARKDOWN_REHYPE_PLUGINS}
        linkSafety={{ enabled: false }}
      >
        {'已修复 D:/project/ai-code/codeMUX/src/App.tsx:20，请查看 D:/project/ai-code/codeMUX/CodeMuxThread.tsx (line 1007)，入口在 `crates/daemon/src/main.rs`。'}
      </Streamdown>,
    );

    const links = await within(container).findAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual([
      'App.tsx:20',
      'CodeMuxThread.tsx:1007',
    ]);

    fireEvent.click(links[1]!);

    await waitFor(() => {
      expect(readFile).toHaveBeenCalledWith(
        'D:/project/ai-code/codeMUX/CodeMuxThread.tsx',
        'D:/project/ai-code/codeMUX',
      );
    });
  });

  it('lifts linkable absolute paths out of inline code, dropping the code wrapper', async () => {
    const { container } = render(
      <Streamdown
        mode="static"
        components={{ a: CodeMuxMarkdownLink }}
        rehypePlugins={CODEMUX_MARKDOWN_REHYPE_PLUGINS}
        linkSafety={{ enabled: false }}
      >
        {'请查看 `D:/project/ai-code/codeMUX/src/App.tsx`。'}
      </Streamdown>,
    );

    const links = await within(container).findAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual(['App.tsx']);
    // 命中路径的行内 code 必须整块剥出：链接不再留在 `<code>` 里，
    // 否则 Streamdown 的行内代码背景块会裹着链接，与裸路径链接两种观感。
    expect(container.querySelector('code')).toBeNull();
  });

  it('keeps inline code without linkable file references wrapped in code', () => {
    const { container } = render(
      <Streamdown
        mode="static"
        components={{ a: CodeMuxMarkdownLink }}
        rehypePlugins={CODEMUX_MARKDOWN_REHYPE_PLUGINS}
        linkSafety={{ enabled: false }}
      >
        {'运行 `npm run build`。'}
      </Streamdown>,
    );

    expect(within(container).queryAllByRole('link')).toEqual([]);
    expect(container.querySelector('code')).not.toBeNull();
  });

  it('rejects bare filenames, paths outside the project, and directories', async () => {
    const { container } = render(
      <Streamdown
        mode="static"
        components={{ a: CodeMuxMarkdownLink }}
        rehypePlugins={CODEMUX_MARKDOWN_REHYPE_PLUGINS}
        linkSafety={{ enabled: false }}
      >
        {'package.json D:/other-project/src/App.tsx:20 D:/project/ai-code/codeMUX/src/: directory D:/project/ai-code/codeMUX/src/App.tsx:20'}
      </Streamdown>,
    );

    const links = await within(container).findAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual(['App.tsx:20']);
  });

  it('resolves formatted relative paths in inline code through the loaded file tree', async () => {
    readFile.mockResolvedValue('# 调研报告');
    const docName = '企宽竣工FTTO与AC-AP-企业路由器设备组件调研.md';
    usePreviewStore.setState({
      treeRoot: [{
        name: 'docs',
        path: 'D:/project/ai-code/codeMUX/docs',
        isDir: true,
        children: [{
          name: 'research',
          path: 'D:/project/ai-code/codeMUX/docs/research',
          isDir: true,
          children: [
            { name: docName, path: `D:/project/ai-code/codeMUX/docs/research/${docName}`, isDir: false },
          ],
        }],
      }],
      treeRootPath: 'D:/project/ai-code/codeMUX',
      projectPath: 'D:/project/ai-code/codeMUX',
    });

    const { container } = render(
      <Streamdown
        mode="static"
        components={{ a: CodeMuxMarkdownLink }}
        rehypePlugins={CODEMUX_MARKDOWN_REHYPE_PLUGINS}
        linkSafety={{ enabled: false }}
      >
        {`调研完成，文档已写入：**\`docs/research/${docName}\`**`}
      </Streamdown>,
    );

    const links = await within(container).findAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual([docName]);

    fireEvent.click(links[0]!);

    await waitFor(() => {
      expect(useSidePanelStore.getState().tabs[0]).toMatchObject({
        kind: 'file',
        filePath: `D:/project/ai-code/codeMUX/docs/research/${docName}`,
        fileContent: '# 调研报告',
      });
    });
  });

  it('resolves relative paths through the loaded file tree when the file lives outside the session project', async () => {
    readFile.mockResolvedValue('# README');
    usePreviewStore.setState({
      treeRoot: [{
        name: 'lnwlcsMicroServiceUniApp',
        path: 'D:/workspace/lnwlcsMicroServiceUniApp',
        isDir: true,
        children: [
          { name: 'README.md', path: 'D:/workspace/lnwlcsMicroServiceUniApp/README.md', isDir: false },
        ],
      }],
      treeRootPath: 'D:/workspace',
      projectPath: 'D:/project/ai-code/codeMUX',
    });
    useProjectStore.setState({
      projects: [
        {
          id: 'project-1',
          name: 'codeMUX',
          roots: [{ path: 'D:/project/ai-code/codeMUX', position: 0, isPrimary: true }],
          created_at: '2026-07-03T00:00:00.000Z',
          updated_at: '2026-07-03T00:00:00.000Z',
        },
        {
          id: 'project-2',
          name: 'lnwlcsMicroServiceUniApp',
          roots: [{ path: 'D:/workspace/lnwlcsMicroServiceUniApp', position: 0, isPrimary: true }],
          created_at: '2026-07-03T00:00:00.000Z',
          updated_at: '2026-07-03T00:00:00.000Z',
        },
      ],
      activeProjectId: 'project-1',
    });

    const { container } = render(
      <Streamdown
        mode="static"
        components={{ a: CodeMuxMarkdownLink }}
        rehypePlugins={CODEMUX_MARKDOWN_REHYPE_PLUGINS}
        linkSafety={{ enabled: false }}
      >
        {'参见 `lnwlcsMicroServiceUniApp/README.md`。'}
      </Streamdown>,
    );

    const links = await within(container).findAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual(['README.md']);

    fireEvent.click(links[0]!);

    await waitFor(() => {
      expect(readFile).toHaveBeenCalledWith(
        'D:/workspace/lnwlcsMicroServiceUniApp/README.md',
        'D:/workspace/lnwlcsMicroServiceUniApp',
      );
    });
  });

  it('keeps relative paths unlinked in the file preview pipeline while absolute paths stay linked', async () => {
    usePreviewStore.setState({ treeRoot: null, treeRootPath: null, projectPath: 'D:/project/ai-code/codeMUX' });

    const { container } = render(
      <Streamdown
        mode="static"
        components={{ a: CodeMuxMarkdownLink }}
        rehypePlugins={CODEMUX_FILE_PREVIEW_REHYPE_PLUGINS}
        linkSafety={{ enabled: false }}
      >
        {'已写入 `docs/research/调研.md`，另见 D:/project/ai-code/codeMUX/docs/design.md'}
      </Streamdown>,
    );

    const links = await within(container).findAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual(['design.md']);
    expect(readFile).not.toHaveBeenCalled();
  });

  it('only links relative paths that exist in the loaded file tree', async () => {
    usePreviewStore.setState({
      treeRoot: [{
        name: 'docs',
        path: 'D:/project/ai-code/codeMUX/docs',
        isDir: true,
        children: [
          { name: 'design.md', path: 'D:/project/ai-code/codeMUX/docs/design.md', isDir: false },
        ],
      }],
      treeRootPath: 'D:/project/ai-code/codeMUX',
      projectPath: 'D:/project/ai-code/codeMUX',
    });

    const { container } = render(
      <Streamdown
        mode="static"
        components={{ a: CodeMuxMarkdownLink }}
        rehypePlugins={CODEMUX_MARKDOWN_REHYPE_PLUGINS}
        linkSafety={{ enabled: false }}
      >
        {'外部引用 ../sibling/design.md 与不存在的 docs/missing.md 均不链接，已跟踪的 docs/design.md 会链接'}
      </Streamdown>,
    );

    const links = await within(container).findAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual(['design.md']);
    expect(readFile).not.toHaveBeenCalled();
  });
});
