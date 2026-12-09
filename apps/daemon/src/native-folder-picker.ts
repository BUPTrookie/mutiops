import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface PickDirectoryParams {
  initialPath?: string;
  title?: string;
}

export interface PickDirectoryResult {
  path: string | null;
  cancelled: boolean;
}

export type FolderPicker = (params?: PickDirectoryParams) => Promise<PickDirectoryResult>;

export const DEFAULT_PICKER_TITLE = '选择工作目录';

const PICKER_TIMEOUT_MS = 180_000;

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function appleScriptString(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

/**
 * Windows picker script. The selected path is emitted as UTF-8 Base64 so that non-ASCII
 * directory names never pass through the console code page.
 */
export function buildWindowsFolderPickerScript(params: PickDirectoryParams = {}): string {
  const initialPath = params.initialPath?.trim() ?? '';
  const title = params.title?.trim() || DEFAULT_PICKER_TITLE;
  return [
    "$ErrorActionPreference = 'Stop'",
    `$initial = ${psSingleQuote(initialPath)}`,
    `$title = ${psSingleQuote(title)}`,
    '$selected = $null',
    '$cancelled = $false',
    '$source = @\'',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class NativeFolderPicker {',
    '  private const uint FOS_PICKFOLDERS = 0x20;',
    '  private const uint FOS_FORCEFILESYSTEM = 0x40;',
    '  private const uint SIGDN_FILESYSPATH = 0x80058000;',
    '  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]',
    '  private static extern int SHCreateItemFromParsingName(string pszPath, IntPtr pbc, ref Guid riid, out IShellItem ppv);',
    '  [DllImport("user32.dll")]',
    '  private static extern IntPtr GetForegroundWindow();',
    '  [ComImport]',
    '  [Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")]',
    '  private class FileOpenDialog { }',
    '  [ComImport]',
    '  [Guid("42f85136-db7e-439c-85f1-e4075d135fc8")]',
    '  [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  private interface IFileDialog {',
    '    [PreserveSig] int Show([In] IntPtr parent);',
    '    void SetFileTypes([In] uint cFileTypes, [In] IntPtr rgFilterSpec);',
    '    void SetFileTypeIndex([In] uint iFileType);',
    '    void GetFileTypeIndex(out uint piFileType);',
    '    void Advise([In] IntPtr pfde, out uint pdwCookie);',
    '    void Unadvise([In] uint dwCookie);',
    '    void SetOptions([In] uint fos);',
    '    void GetOptions(out uint pfos);',
    '    void SetDefaultFolder([In] IShellItem psi);',
    '    void SetFolder([In] IShellItem psi);',
    '    void GetFolder(out IShellItem ppsi);',
    '    void GetCurrentSelection(out IShellItem ppsi);',
    '    void SetFileName([In, MarshalAs(UnmanagedType.LPWStr)] string pszName);',
    '    void GetFileName([MarshalAs(UnmanagedType.LPWStr)] out string pszName);',
    '    void SetTitle([In, MarshalAs(UnmanagedType.LPWStr)] string pszTitle);',
    '    void SetOkButtonLabel([In, MarshalAs(UnmanagedType.LPWStr)] string pszText);',
    '    void SetFileNameLabel([In, MarshalAs(UnmanagedType.LPWStr)] string pszLabel);',
    '    void GetResult(out IShellItem ppsi);',
    '    void AddPlace([In] IShellItem psi, int fdap);',
    '    void SetDefaultExtension([In, MarshalAs(UnmanagedType.LPWStr)] string pszDefaultExtension);',
    '    void Close([MarshalAs(UnmanagedType.Error)] int hr);',
    '    void SetClientGuid([In] ref Guid guid);',
    '    void ClearClientData();',
    '    void SetFilter([In] IntPtr pFilter);',
    '  }',
    '  [ComImport]',
    '  [Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe")]',
    '  [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  private interface IShellItem {',
    '    void BindToHandler(IntPtr pbc, ref Guid bhid, ref Guid riid, out IntPtr ppv);',
    '    void GetParent(out IShellItem ppsi);',
    '    void GetDisplayName(uint sigdnName, [MarshalAs(UnmanagedType.LPWStr)] out string ppszName);',
    '    void GetAttributes(uint sfgaoMask, out uint psfgaoAttribs);',
    '    void Compare(IShellItem psi, uint hint, out int piOrder);',
    '  }',
    '  [ComImport]',
    '  [Guid("d57c7288-d4ad-4768-be02-9d969532d960")]',
    '  [InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]',
    '  private interface IFileOpenDialog : IFileDialog {',
    '    void GetResults([MarshalAs(UnmanagedType.Interface)] out IntPtr ppenum);',
    '    void GetSelectedItems([MarshalAs(UnmanagedType.Interface)] out IntPtr ppsai);',
    '  }',
    '  public static string Pick(string initialPath, string title, out bool cancelled) {',
    '    cancelled = false;',
    '    var dialog = (IFileOpenDialog)new FileOpenDialog();',
    '    uint options;',
    '    dialog.GetOptions(out options);',
    '    dialog.SetOptions(options | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM);',
    '    if (!string.IsNullOrEmpty(title)) dialog.SetTitle(title);',
    '    if (!string.IsNullOrEmpty(initialPath)) {',
    '      var iid = typeof(IShellItem).GUID;',
    '      IShellItem folder;',
    '      if (SHCreateItemFromParsingName(initialPath, IntPtr.Zero, ref iid, out folder) == 0) {',
    '        dialog.SetFolder(folder);',
    '      }',
    '    }',
    '    int hr = dialog.Show(GetForegroundWindow());',
    '    if (hr != 0) {',
    '      cancelled = (hr == unchecked((int)0x800704C7));',
    '      return null;',
    '    }',
    '    IShellItem item;',
    '    dialog.GetResult(out item);',
    '    string selected;',
    '    item.GetDisplayName(SIGDN_FILESYSPATH, out selected);',
    '    return selected;',
    '  }',
    '}',
    '\'@',
    'try {',
    '  Add-Type -TypeDefinition $source -ErrorAction Stop',
    '  $selected = [NativeFolderPicker]::Pick($initial, $title, [ref]$cancelled)',
    '} catch {',
    '  $cancelled = $false',
    '  $selected = $null',
    '}',
    'if (-not $selected -and -not $cancelled) {',
    "  Add-Type -AssemblyName System.Windows.Forms",
    '  $dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
    '  if ($title) { $dialog.Description = $title; $dialog.UseDescriptionForTitle = $true }',
    '  if ($initial -and (Test-Path -LiteralPath $initial)) { $dialog.SelectedPath = $initial }',
    '  if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {',
    '    $selected = $dialog.SelectedPath',
    '  }',
    '}',
    'if ($selected) {',
    '  [Console]::Out.Write([Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes([string]$selected)))',
    '}',
  ].join('\n');
}

/** UTF-16LE Base64 required by `powershell.exe -EncodedCommand`. */
export function encodePowerShellCommand(script: string): string {
  return Buffer.from(script, 'utf16le').toString('base64');
}

/** Decode the stdout convention shared by all native pickers. */
export function decodePickerOutput(stdout: string): string | null {
  const line = stdout
    .split(/\r?\n/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .pop();
  if (!line) {
    return null;
  }
  const decoded = Buffer.from(line, 'base64').toString('utf8').trim();
  return decoded.length > 0 ? decoded : null;
}

export function buildMacFolderPickerScript(params: PickDirectoryParams = {}): string {
  const title = appleScriptString(params.title?.trim() || DEFAULT_PICKER_TITLE);
  const initial = params.initialPath?.trim();
  const location = initial
    ? ` default location (POSIX file "${appleScriptString(initial)}")`
    : '';
  return `POSIX path of (choose folder with prompt "${title}"${location})`;
}

function normalizePickedPath(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }
  const normalized = path.normalize(trimmed);
  if (normalized.length > 1 && /[\\/]$/.test(normalized)) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function isMissingCommand(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

async function pickOnWindows(params: PickDirectoryParams): Promise<PickDirectoryResult> {
  const script = buildWindowsFolderPickerScript(params);
  const encoded = encodePowerShellCommand(script);
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', encoded],
    { timeout: PICKER_TIMEOUT_MS, maxBuffer: 1024 * 1024, windowsHide: false },
  );
  const selected = decodePickerOutput(stdout);
  return { path: selected, cancelled: selected === null };
}

async function pickOnMac(params: PickDirectoryParams): Promise<PickDirectoryResult> {
  const script = buildMacFolderPickerScript(params);
  try {
    const { stdout } = await execFileAsync('osascript', ['-e', script], {
      timeout: PICKER_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
    });
    const selected = normalizePickedPath(stdout);
    return { path: selected, cancelled: selected === null };
  } catch (err) {
    if (isMissingCommand(err)) {
      throw new Error('未找到 osascript，无法打开系统文件夹选择器。');
    }
    return { path: null, cancelled: true };
  }
}

async function pickOnLinux(params: PickDirectoryParams): Promise<PickDirectoryResult> {
  const title = params.title?.trim() || DEFAULT_PICKER_TITLE;
  const initial = params.initialPath?.trim();
  const zenityArgs = ['--file-selection', '--directory', `--title=${title}`];
  if (initial) {
    zenityArgs.push(`--filename=${initial}`);
  }
  const kdialogArgs = [
    '--getexistingdirectory',
    ...(initial ? [initial] : []),
    '--title',
    title,
  ];
  const candidates = [
    { bin: 'zenity', args: zenityArgs },
    { bin: 'kdialog', args: kdialogArgs },
  ];

  for (const candidate of candidates) {
    try {
      const { stdout } = await execFileAsync(candidate.bin, candidate.args, {
        timeout: PICKER_TIMEOUT_MS,
        maxBuffer: 1024 * 1024,
      });
      const selected = normalizePickedPath(stdout);
      return { path: selected, cancelled: selected === null };
    } catch (err) {
      if (isMissingCommand(err)) {
        continue;
      }
      return { path: null, cancelled: true };
    }
  }
  throw new Error('未找到 zenity 或 kdialog，无法打开系统文件夹选择器。');
}

/** Platform-dispatching picker used by the daemon unless a test injects a mock. */
export function createNativeFolderPicker(): FolderPicker {
  return async (params = {}) => {
    if (process.platform === 'win32') {
      return pickOnWindows(params);
    }
    if (process.platform === 'darwin') {
      return pickOnMac(params);
    }
    if (process.platform === 'linux') {
      return pickOnLinux(params);
    }
    throw new Error(`当前平台 ${process.platform} 不支持原生文件夹选择。`);
  };
}
