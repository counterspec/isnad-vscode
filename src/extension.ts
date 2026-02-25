import * as vscode from 'vscode';
import { exec } from 'child_process';
import * as path from 'path';

// Diagnostic collection for inline warnings
let diagnosticCollection: vscode.DiagnosticCollection;
let statusBarItem: vscode.StatusBarItem;
let outputChannel: vscode.OutputChannel;

// Cache scan results to avoid re-scanning unchanged files
const scanCache = new Map<string, { mtime: number; findings: Finding[] }>();

interface Finding {
    severity: string;
    pattern_id: string;
    description: string;
    file: string;
    line: number;
    match: string;
    context?: string;
}

interface ScanResult {
    version: string;
    path: string;
    trust_level: string;
    content_hash: string;
    summary: {
        trust_level: string;
        files_scanned: number;
        findings: { danger: number; warn: number; info: number };
    };
    findings: Finding[];
    errors: string[];
    warnings: string[];
}

export function activate(context: vscode.ExtensionContext) {
    outputChannel = vscode.window.createOutputChannel('ISNAD Scan');
    diagnosticCollection = vscode.languages.createDiagnosticCollection('isnad-scan');
    
    // Status bar
    statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
    statusBarItem.command = 'isnad-scan.scanWorkspace';
    statusBarItem.tooltip = 'ISNAD Scan — Click to scan workspace';
    updateStatusBar('idle');
    statusBarItem.show();

    // Commands
    context.subscriptions.push(
        vscode.commands.registerCommand('isnad-scan.scanWorkspace', () => scanWorkspace()),
        vscode.commands.registerCommand('isnad-scan.scanFile', () => {
            const editor = vscode.window.activeTextEditor;
            if (editor) {
                scanDocument(editor.document);
            }
        }),
        diagnosticCollection,
        statusBarItem,
        outputChannel,
    );

    // Auto-scan on save
    context.subscriptions.push(
        vscode.workspace.onDidSaveTextDocument((doc) => {
            const config = vscode.workspace.getConfiguration('isnad-scan');
            if (config.get<boolean>('scanOnSave', true)) {
                scanDocument(doc);
            }
        })
    );

    // Auto-scan on open
    context.subscriptions.push(
        vscode.workspace.onDidOpenTextDocument((doc) => {
            const config = vscode.workspace.getConfiguration('isnad-scan');
            if (config.get<boolean>('scanOnOpen', true)) {
                scanDocument(doc);
            }
        })
    );

    // Scan on activation if workspace has skill files
    if (vscode.workspace.workspaceFolders) {
        // Delay initial scan slightly
        setTimeout(() => scanWorkspace(), 2000);
    }

    outputChannel.appendLine('[ISNAD] Extension activated');
}

function updateStatusBar(state: 'idle' | 'scanning' | 'safe' | 'caution' | 'danger' | 'error') {
    switch (state) {
        case 'idle':
            statusBarItem.text = '$(shield) ISNAD';
            statusBarItem.backgroundColor = undefined;
            break;
        case 'scanning':
            statusBarItem.text = '$(loading~spin) ISNAD scanning...';
            statusBarItem.backgroundColor = undefined;
            break;
        case 'safe':
            statusBarItem.text = '$(shield) ISNAD: Safe';
            statusBarItem.backgroundColor = undefined;
            break;
        case 'caution':
            statusBarItem.text = '$(warning) ISNAD: Caution';
            statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
            break;
        case 'danger':
            statusBarItem.text = '$(error) ISNAD: Danger';
            statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
            break;
        case 'error':
            statusBarItem.text = '$(error) ISNAD: Error';
            statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
            break;
    }
}

function getPythonPath(): string {
    return vscode.workspace.getConfiguration('isnad-scan').get<string>('pythonPath', 'python3');
}

function showInfoFindings(): boolean {
    return vscode.workspace.getConfiguration('isnad-scan').get<boolean>('showInfoFindings', false);
}

async function runIsnadScan(targetPath: string): Promise<ScanResult | null> {
    const python = getPythonPath();
    const verbose = showInfoFindings() ? '-v' : '';
    const cmd = `${python} -m isnad_scan ${verbose} --json "${targetPath}"`;

    return new Promise((resolve) => {
        exec(cmd, { maxBuffer: 5 * 1024 * 1024, timeout: 30000 }, (error, stdout, stderr) => {
            // isnad-scan uses exit codes 0-3, all produce JSON on stdout
            if (stdout.trim()) {
                try {
                    const result = JSON.parse(stdout.trim());
                    resolve(result);
                } catch (e) {
                    outputChannel.appendLine(`[ISNAD] JSON parse error: ${e}`);
                    outputChannel.appendLine(`[ISNAD] stdout: ${stdout.substring(0, 500)}`);
                    resolve(null);
                }
            } else {
                // No output at all — probably isnad-scan not installed
                if (stderr && stderr.includes('No module named')) {
                    vscode.window.showErrorMessage(
                        'isnad-scan not found. Install it with: pip install isnad-scan',
                        'Install Now'
                    ).then((choice) => {
                        if (choice === 'Install Now') {
                            const terminal = vscode.window.createTerminal('ISNAD');
                            terminal.sendText(`${python} -m pip install isnad-scan`);
                            terminal.show();
                        }
                    });
                }
                outputChannel.appendLine(`[ISNAD] Scan failed: ${stderr || 'no output'}`);
                resolve(null);
            }
        });
    });
}

function severityToDiagnostic(severity: string): vscode.DiagnosticSeverity {
    switch (severity) {
        case 'danger': return vscode.DiagnosticSeverity.Error;
        case 'warn': return vscode.DiagnosticSeverity.Warning;
        case 'info': return vscode.DiagnosticSeverity.Information;
        default: return vscode.DiagnosticSeverity.Warning;
    }
}

function findingsToUri(findings: Finding[]): Map<string, vscode.Diagnostic[]> {
    const map = new Map<string, vscode.Diagnostic[]>();
    
    for (const f of findings) {
        const uri = f.file;
        if (!map.has(uri)) {
            map.set(uri, []);
        }

        const line = Math.max(0, f.line - 1); // 0-indexed
        const range = new vscode.Range(line, 0, line, 200);
        
        const diag = new vscode.Diagnostic(
            range,
            `[${f.pattern_id}] ${f.description}`,
            severityToDiagnostic(f.severity)
        );
        diag.source = 'isnad-scan';
        diag.code = f.pattern_id;
        
        // Add matched text as related info
        if (f.match) {
            diag.relatedInformation = [
                new vscode.DiagnosticRelatedInformation(
                    new vscode.Location(vscode.Uri.file(f.file), range),
                    `Matched: ${f.match.substring(0, 100)}`
                )
            ];
        }

        map.get(uri)!.push(diag);
    }

    return map;
}

async function scanDocument(doc: vscode.TextDocument) {
    // Only scan files in known scannable extensions
    const ext = path.extname(doc.fileName).toLowerCase();
    const scannableExts = new Set([
        '.py', '.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs',
        '.sh', '.bash', '.md', '.markdown', '.txt',
        '.html', '.htm', '.xml',
        '.yaml', '.yml', '.json', '.toml', '.ini', '.cfg',
        '.env',
    ]);
    const alwaysScan = new Set(['SKILL.md', 'README.md', 'AGENTS.md']);
    const basename = path.basename(doc.fileName);

    if (!scannableExts.has(ext) && !alwaysScan.has(basename)) {
        return;
    }

    // Check if file is in a workspace folder
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
    if (!folder) { return; }

    // Scan the containing directory (isnad-scan works on directories)
    // But for single-file speed, scan just the file's parent skill dir
    const skillDir = findSkillRoot(doc.fileName, folder.uri.fsPath);
    
    outputChannel.appendLine(`[ISNAD] Scanning: ${skillDir}`);
    updateStatusBar('scanning');

    const result = await runIsnadScan(skillDir);
    if (!result) {
        updateStatusBar('error');
        return;
    }

    applyResults(result);
}

async function scanWorkspace() {
    const folders = vscode.workspace.workspaceFolders;
    if (!folders) {
        vscode.window.showInformationMessage('No workspace open');
        return;
    }

    updateStatusBar('scanning');
    diagnosticCollection.clear();
    outputChannel.appendLine(`[ISNAD] Scanning workspace...`);

    let worstLevel = 'SAFE';

    for (const folder of folders) {
        const result = await runIsnadScan(folder.uri.fsPath);
        if (!result) { continue; }

        applyResults(result);

        // Track worst trust level
        if (result.trust_level === 'DANGER') { worstLevel = 'DANGER'; }
        else if (result.trust_level === 'WARN' && worstLevel !== 'DANGER') { worstLevel = 'WARN'; }
        else if (result.trust_level === 'CAUTION' && worstLevel === 'SAFE') { worstLevel = 'CAUTION'; }
    }

    const statusMap: Record<string, 'safe' | 'caution' | 'danger'> = {
        'SAFE': 'safe',
        'CAUTION': 'caution',
        'WARN': 'danger',
        'DANGER': 'danger',
    };
    updateStatusBar(statusMap[worstLevel] || 'safe');

    outputChannel.appendLine(`[ISNAD] Workspace scan complete: ${worstLevel}`);
}

function applyResults(result: ScanResult) {
    const diagsByFile = findingsToUri(result.findings);

    for (const [filePath, diags] of diagsByFile) {
        const uri = vscode.Uri.file(filePath);
        diagnosticCollection.set(uri, diags);
    }

    // Update status based on trust level
    if (result.trust_level === 'DANGER') {
        updateStatusBar('danger');
    } else if (result.trust_level === 'WARN' || result.trust_level === 'CAUTION') {
        updateStatusBar('caution');
    } else {
        updateStatusBar('safe');
    }

    // Show notification for dangerous findings
    const dangerCount = result.summary.findings.danger;
    if (dangerCount > 0) {
        vscode.window.showWarningMessage(
            `ISNAD Scan: ${dangerCount} DANGER finding${dangerCount > 1 ? 's' : ''} detected!`,
            'Show Output'
        ).then((choice) => {
            if (choice === 'Show Output') {
                outputChannel.show();
            }
        });
    }
}

/**
 * Walk up from a file to find the skill root (directory containing SKILL.md)
 * Falls back to workspace root.
 */
function findSkillRoot(filePath: string, workspaceRoot: string): string {
    let dir = path.dirname(filePath);
    const fs = require('fs');
    
    while (dir.length >= workspaceRoot.length) {
        if (fs.existsSync(path.join(dir, 'SKILL.md'))) {
            return dir;
        }
        const parent = path.dirname(dir);
        if (parent === dir) { break; }
        dir = parent;
    }

    // No SKILL.md found — scan the file's directory
    return path.dirname(filePath);
}

export function deactivate() {
    diagnosticCollection?.dispose();
    statusBarItem?.dispose();
    outputChannel?.dispose();
}
