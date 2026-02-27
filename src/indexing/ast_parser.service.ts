import { Injectable, Logger } from '@nestjs/common';
import { parse, TSESTree } from '@typescript-eslint/typescript-estree';
import * as crypto from 'crypto';
import * as path from 'path';
import { SymbolNode } from './json.store';

// Everything the parser extracts from one file
export interface ParsedFile {
    fileId: string;          // relative path, used as stable ID
    language: string;
    linesOfCode: number;
    symbols: SymbolNode[];

    // Edges to store in graph.json
    callEdges: { fromId: string; toName: string }[];
    childEdges: { childId: string; parentId: string }[];
    importEdges: { symbolId: string; fromFileId: string; toFilePath: string }[];
    inheritanceEdges: { childId: string; parentName: string; type: 'EXTENDS' | 'IMPLEMENTS' }[];
}

@Injectable()
export class AstParserService {
    private readonly logger = new Logger(AstParserService.name);

    // ─────────────────────────────────────────────────────────────
    // ENTRY POINT
    // ─────────────────────────────────────────────────────────────
    parse(filePath: string, source: string): ParsedFile {
        const language = this.detectLanguage(filePath);
        const linesOfCode = source.split('\n').length;

        // CSS and HTML: create a single file-level symbol (no TS AST parsing)
        const ext = path.extname(filePath).toLowerCase();
        if (ext === '.css' || ext === '.html') {
            const basename = path.basename(filePath);
            const fileSymbol: SymbolNode = {
                id: `${filePath}::file::${basename}::1`,
                name: basename,
                kind: 'file',
                filePath,
                language,
                startLine: 1,
                endLine: linesOfCode,
                startCol: 0,
                signature: `${ext === '.css' ? 'CSS' : 'HTML'} file: ${basename}`,
                isExported: false,
                isAsync: false,
                docComment: '',
                bodyText: source.slice(0, 8000), // cap for embedding
            };
            return {
                fileId: filePath,
                language,
                linesOfCode,
                symbols: [fileSymbol],
                callEdges: [],
                childEdges: [],
                importEdges: [],
                inheritanceEdges: [],
            };
        }

        let program: TSESTree.Program;
        try {
            program = parse(source, {
                jsx: language === 'tsx' || language === 'jsx',
                loc: true,
                range: true,
                comment: true,
                errorOnUnknownASTType: false,
            });
        } catch (err) {
            this.logger.warn(`Parse error ${filePath}: ${err.message}`);
            return {
                fileId: filePath, language, linesOfCode,
                symbols: [], callEdges: [], childEdges: [], importEdges: [], inheritanceEdges: [],
            };
        }

        const ctx = new FileParseContext(filePath, language, source);
        ctx.walkBody(program.body as TSESTree.Node[]);

        return {
            fileId: filePath,
            language,
            linesOfCode,
            symbols: ctx.symbols,
            callEdges: ctx.callEdges,
            childEdges: ctx.childEdges,
            importEdges: ctx.importEdges,
            inheritanceEdges: ctx.inheritanceEdges,
        };
    }

    detectLanguage(filePath: string): string {
        const ext = path.extname(filePath).toLowerCase();
        return { '.ts': 'typescript', '.tsx': 'tsx', '.js': 'javascript', '.jsx': 'jsx', '.css': 'css', '.html': 'html' }[ext] ?? 'typescript';
    }
}

// ─────────────────────────────────────────────────────────────────────────────
// FILE PARSE CONTEXT — stateful walker for one file
// ─────────────────────────────────────────────────────────────────────────────
class FileParseContext {
    symbols: SymbolNode[] = [];
    callEdges: { fromId: string; toName: string }[] = [];
    childEdges: { childId: string; parentId: string }[] = [];
    importEdges: { symbolId: string; fromFileId: string; toFilePath: string }[] = [];
    inheritanceEdges: { childId: string; parentName: string; type: 'EXTENDS' | 'IMPLEMENTS' }[] = [];

    constructor(
        private filePath: string,
        private language: string,
        private source: string,
    ) { }

    // ── Public walker ──────────────────────────────────────────
    walkBody(nodes: TSESTree.Node[], parentId?: string) {
        for (const node of nodes) {
            if (!node) continue;
            this.visitNode(node, parentId);
        }
    }

    // ── Node visitor — dispatches by type ─────────────────────
    private visitNode(node: TSESTree.Node, parentId?: string) {
        switch (node.type) {
            case 'FunctionDeclaration':
                return this.visitFunction(node as TSESTree.FunctionDeclaration, parentId);

            case 'VariableDeclaration':
                return this.visitVarDecl(node as TSESTree.VariableDeclaration, parentId);

            case 'ClassDeclaration':
                return this.visitClass(node as TSESTree.ClassDeclaration, parentId);

            case 'TSInterfaceDeclaration':
                return this.visitInterface(node as TSESTree.TSInterfaceDeclaration, parentId);

            case 'TSTypeAliasDeclaration':
                return this.visitTypeAlias(node as TSESTree.TSTypeAliasDeclaration, parentId);

            case 'TSEnumDeclaration':
                return this.visitEnum(node as TSESTree.TSEnumDeclaration, parentId);

            case 'ImportDeclaration':
                return this.visitImport(node as TSESTree.ImportDeclaration);

            case 'ExportNamedDeclaration': {
                const n = node as TSESTree.ExportNamedDeclaration;
                if (n.declaration) {
                    // Walk the inner declaration, mark exported
                    const before = this.symbols.length;
                    this.visitNode(n.declaration, parentId);
                    for (let i = before; i < this.symbols.length; i++) {
                        this.symbols[i].isExported = true;
                    }
                }
                // export { foo, bar } — record re-exports
                for (const spec of n.specifiers ?? []) {
                    const name = (spec.local as TSESTree.Identifier).name;
                    const existing = this.symbols.find(s => s.name === name);
                    if (existing) existing.isExported = true;
                }
                return;
            }

            case 'ExportDefaultDeclaration': {
                const n = node as TSESTree.ExportDefaultDeclaration;
                const before = this.symbols.length;
                this.visitNode(n.declaration as TSESTree.Node, parentId);
                for (let i = before; i < this.symbols.length; i++) {
                    this.symbols[i].isExported = true;
                }
                return;
            }

            case 'TSModuleDeclaration': {
                const n = node as TSESTree.TSModuleDeclaration;
                if (n.id.type === 'Identifier' && n.body?.type === 'TSModuleBlock') {
                    const nsId = this.makeId(n.id.name, 'namespace', n.loc?.start.line ?? 0);
                    this.pushSymbol({
                        id: nsId, name: n.id.name, kind: 'namespace',
                        filePath: this.filePath, language: this.language,
                        startLine: n.loc?.start.line ?? 0, endLine: n.loc?.end.line ?? 0,
                        startCol: n.loc?.start.column ?? 0,
                        signature: `namespace ${n.id.name}`,
                        isExported: false, isAsync: false,
                        docComment: this.getDoc(n),
                        bodyText: this.slice(n),
                    });
                    this.walkBody(n.body.body, nsId);
                }
                return;
            }
        }
    }

    // ── Visitors ────────────────────────────────────────────────

    private visitFunction(node: TSESTree.FunctionDeclaration, parentId?: string) {
        if (!node.id?.name) return;
        const id = this.makeId(node.id.name, 'function', node.loc?.start.line ?? 0);
        this.pushSymbol({
            id, name: node.id.name, kind: 'function',
            filePath: this.filePath, language: this.language,
            startLine: node.loc?.start.line ?? 0, endLine: node.loc?.end.line ?? 0,
            startCol: node.loc?.start.column ?? 0,
            signature: this.fnSignature(node.id.name, node, false),
            isExported: false, isAsync: node.async ?? false,
            docComment: this.getDoc(node),
            bodyText: this.slice(node),
        });
        if (parentId) this.childEdges.push({ childId: id, parentId });
        this.extractCalls(id, node);
    }

    private visitVarDecl(node: TSESTree.VariableDeclaration, parentId?: string) {
        for (const decl of node.declarations) {
            if (decl.id.type !== 'Identifier') continue;
            const name = (decl.id as TSESTree.Identifier).name;
            const isArrow = decl.init?.type === 'ArrowFunctionExpression' || decl.init?.type === 'FunctionExpression';
            const id = this.makeId(name, isArrow ? 'function' : 'variable', decl.loc?.start.line ?? 0);
            const sym: SymbolNode = {
                id, name, kind: isArrow ? 'function' : 'variable',
                filePath: this.filePath, language: this.language,
                startLine: decl.loc?.start.line ?? 0, endLine: decl.loc?.end.line ?? 0,
                startCol: decl.loc?.start.column ?? 0,
                signature: `${node.kind} ${name}${isArrow ? ' = (...) => ...' : ''}`,
                isExported: false, isAsync: (decl.init as any)?.async ?? false,
                docComment: this.getDoc(node),
                bodyText: this.slice(decl),
            };
            this.pushSymbol(sym);
            if (parentId) this.childEdges.push({ childId: id, parentId });
            if (isArrow && decl.init) this.extractCalls(id, decl.init);
        }
    }

    private visitClass(node: TSESTree.ClassDeclaration, parentId?: string) {
        if (!node.id?.name) return;
        const name = node.id.name;
        const classId = this.makeId(name, 'class', node.loc?.start.line ?? 0);

        // Build extends / implements info
        const superClass = node.superClass ? this.nodeName(node.superClass) : null;
        const interfaces = (node.implements ?? [])
            .map((i: any) => this.nodeName(i.expression ?? i))
            .filter(Boolean);

        const signature = [
            `class ${name}`,
            superClass ? `extends ${superClass}` : '',
            interfaces.length ? `implements ${interfaces.join(', ')}` : '',
        ].filter(Boolean).join(' ');

        this.pushSymbol({
            id: classId, name, kind: 'class',
            filePath: this.filePath, language: this.language,
            startLine: node.loc?.start.line ?? 0, endLine: node.loc?.end.line ?? 0,
            startCol: node.loc?.start.column ?? 0,
            signature, isExported: false, isAsync: false,
            docComment: this.getDoc(node),
            bodyText: this.slice(node).slice(0, 1500), // cap body text
        });

        if (parentId) this.childEdges.push({ childId: classId, parentId });
        if (superClass) this.inheritanceEdges.push({ childId: classId, parentName: superClass, type: 'EXTENDS' });
        for (const iface of interfaces) {
            if (iface) this.inheritanceEdges.push({ childId: classId, parentName: iface, type: 'IMPLEMENTS' });
        }

        // Walk class members
        for (const member of node.body.body) {
            if (member.type === 'MethodDefinition') {
                this.visitMethod(member as TSESTree.MethodDefinition, classId, name);
            } else if (member.type === 'PropertyDefinition') {
                this.visitProperty(member as TSESTree.PropertyDefinition, classId, name);
            }
        }
    }

    private visitMethod(node: TSESTree.MethodDefinition, classId: string, className: string) {
        const mName = this.memberName(node.key);
        if (!mName) return;
        const fn = node.value as TSESTree.FunctionExpression;
        const id = this.makeId(`${className}.${mName}`, 'method', node.loc?.start.line ?? 0);

        const kindPrefix = node.kind === 'get' ? 'get ' : node.kind === 'set' ? 'set ' : '';
        const staticPrefix = node.static ? 'static ' : '';
        const params = fn.params.map(p => this.slice(p)).join(', ');
        const retType = fn.returnType ? this.slice(fn.returnType) : '';

        this.pushSymbol({
            id, name: mName, kind: 'method',
            filePath: this.filePath, language: this.language,
            startLine: node.loc?.start.line ?? 0, endLine: node.loc?.end.line ?? 0,
            startCol: node.loc?.start.column ?? 0,
            signature: `${className}.${staticPrefix}${kindPrefix}${mName}(${params})${retType}`,
            isExported: false, isAsync: fn.async ?? false,
            docComment: this.getDoc(node),
            bodyText: this.slice(node),
        });

        this.childEdges.push({ childId: id, parentId: classId });
        this.extractCalls(id, fn);
    }

    private visitProperty(node: TSESTree.PropertyDefinition, classId: string, className: string) {
        const pName = this.memberName(node.key);
        if (!pName) return;
        const id = this.makeId(`${className}.${pName}`, 'property', node.loc?.start.line ?? 0);
        const typeAnn = node.typeAnnotation ? this.slice(node.typeAnnotation) : ': any';

        this.pushSymbol({
            id, name: pName, kind: 'property',
            filePath: this.filePath, language: this.language,
            startLine: node.loc?.start.line ?? 0, endLine: node.loc?.end.line ?? 0,
            startCol: node.loc?.start.column ?? 0,
            signature: `${className}.${pName}${typeAnn}`,
            isExported: false, isAsync: false,
            docComment: this.getDoc(node),
            bodyText: this.slice(node),
        });
        this.childEdges.push({ childId: id, parentId: classId });
    }

    private visitInterface(node: TSESTree.TSInterfaceDeclaration, parentId?: string) {
        const name = node.id.name;
        const id = this.makeId(name, 'interface', node.loc?.start.line ?? 0);
        const extendsNames = (node.extends ?? [])
            .map((e: any) => this.nodeName(e.expression ?? e)).filter(Boolean);

        this.pushSymbol({
            id, name, kind: 'interface',
            filePath: this.filePath, language: this.language,
            startLine: node.loc?.start.line ?? 0, endLine: node.loc?.end.line ?? 0,
            startCol: node.loc?.start.column ?? 0,
            signature: `interface ${name}${extendsNames.length ? ` extends ${extendsNames.join(', ')}` : ''}`,
            isExported: false, isAsync: false,
            docComment: this.getDoc(node),
            bodyText: this.slice(node),
        });
        if (parentId) this.childEdges.push({ childId: id, parentId });
        for (const e of extendsNames) {
            if (e) this.inheritanceEdges.push({ childId: id, parentName: e, type: 'EXTENDS' });
        }
    }

    private visitTypeAlias(node: TSESTree.TSTypeAliasDeclaration, parentId?: string) {
        const name = node.id.name;
        const id = this.makeId(name, 'type', node.loc?.start.line ?? 0);
        this.pushSymbol({
            id, name, kind: 'type',
            filePath: this.filePath, language: this.language,
            startLine: node.loc?.start.line ?? 0, endLine: node.loc?.end.line ?? 0,
            startCol: node.loc?.start.column ?? 0,
            signature: `type ${name} = ${this.slice(node.typeAnnotation).slice(0, 120)}`,
            isExported: false, isAsync: false,
            docComment: this.getDoc(node),
            bodyText: this.slice(node),
        });
        if (parentId) this.childEdges.push({ childId: id, parentId });
    }

    private visitEnum(node: TSESTree.TSEnumDeclaration, parentId?: string) {
        const name = node.id.name;
        const id = this.makeId(name, 'enum', node.loc?.start.line ?? 0);
        const members = node.members.map((m: any) => this.memberName(m.id) ?? '?').join(', ');
        this.pushSymbol({
            id, name, kind: 'enum',
            filePath: this.filePath, language: this.language,
            startLine: node.loc?.start.line ?? 0, endLine: node.loc?.end.line ?? 0,
            startCol: node.loc?.start.column ?? 0,
            signature: `enum ${name} { ${members} }`,
            isExported: false, isAsync: false,
            docComment: this.getDoc(node),
            bodyText: this.slice(node),
        });
        if (parentId) this.childEdges.push({ childId: id, parentId });
    }

    private visitImport(node: TSESTree.ImportDeclaration) {
        const modulePath = String(node.source.value);
        // Only track relative imports (these point to project files)
        const isRelative = modulePath.startsWith('.');

        for (const spec of node.specifiers) {
            const localName = spec.local.name;
            const imported =
                spec.type === 'ImportDefaultSpecifier' ? 'default' :
                    spec.type === 'ImportNamespaceSpecifier' ? '*' :
                        ((spec as TSESTree.ImportSpecifier).imported as TSESTree.Identifier).name;

            const id = this.makeId(`import:${localName}`, 'import', node.loc?.start.line ?? 0);
            this.pushSymbol({
                id, name: localName, kind: 'import',
                filePath: this.filePath, language: this.language,
                startLine: node.loc?.start.line ?? 0, endLine: node.loc?.start.line ?? 0,
                startCol: 0,
                signature: `import { ${imported} as ${localName} } from '${modulePath}'`,
                isExported: false, isAsync: false, docComment: '',
                bodyText: `import { ${imported} } from '${modulePath}'`,
            });

            if (isRelative) {
                // Resolve relative path for the import edge
                const resolved = this.resolveRelative(modulePath);
                this.importEdges.push({ symbolId: id, fromFileId: this.filePath, toFilePath: resolved });
            }
        }
    }

    // ── Call extraction — find all CallExpression within a node ──
    private extractCalls(fromId: string, node: TSESTree.Node) {
        const walk = (n: any) => {
            if (!n || typeof n !== 'object') return;
            if (n.type === 'CallExpression') {
                if (n.callee?.type === 'Identifier') {
                    this.callEdges.push({ fromId, toName: n.callee.name });
                } else if (n.callee?.type === 'MemberExpression' && n.callee.property?.type === 'Identifier') {
                    this.callEdges.push({ fromId, toName: n.callee.property.name });
                }
            }
            for (const key of Object.keys(n)) {
                if (key === 'parent') continue;
                const child = n[key];
                if (Array.isArray(child)) child.forEach(walk);
                else if (child && typeof child === 'object' && child.type) walk(child);
            }
        };
        walk(node);
    }

    // ── Helpers ───────────────────────────────────────────────

    private pushSymbol(sym: SymbolNode) {
        // Deduplicate by id
        if (!this.symbols.find(s => s.id === sym.id)) {
            this.symbols.push(sym);
        }
    }

    private makeId(name: string, kind: string, line: number): string {
        const raw = `${this.filePath}::${kind}::${name}::${line}`;
        // Keep it readable but bounded
        return raw.length > 200 ? raw.slice(0, 196) + '_' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 4) : raw;
    }

    private slice(node: TSESTree.Node): string {
        if (!node.range) return '';
        return this.source.slice(node.range[0], node.range[1]);
    }

    private getDoc(node: TSESTree.Node): string {
        const start = node.range?.[0] ?? 0;
        const preceding = this.source.slice(Math.max(0, start - 400), start);
        const match = preceding.match(/\/\*\*([\s\S]*?)\*\/\s*$/);
        return match ? match[0].trim() : '';
    }

    private memberName(key: TSESTree.Node): string | null {
        if (key.type === 'Identifier') return (key as TSESTree.Identifier).name;
        if (key.type === 'Literal') return String((key as TSESTree.Literal).value);
        return null;
    }

    private nodeName(node: TSESTree.Node): string | null {
        if (!node) return null;
        if (node.type === 'Identifier') return (node as TSESTree.Identifier).name;
        if (node.type === 'MemberExpression') {
            const me = node as TSESTree.MemberExpression;
            return `${this.nodeName(me.object)}.${this.nodeName(me.property)}`;
        }
        return null;
    }

    private fnSignature(name: string, node: TSESTree.FunctionDeclaration | TSESTree.FunctionExpression, isMethod: boolean): string {
        const params = node.params.map(p => this.slice(p)).join(', ');
        const ret = node.returnType ? this.slice(node.returnType) : '';
        const asyncPfx = node.async ? 'async ' : '';
        return `${asyncPfx}function ${name}(${params})${ret}`;
    }

    private resolveRelative(modulePath: string): string {
        const dir = this.filePath.split('/').slice(0, -1).join('/');
        const exts = ['.ts', '.tsx', '.js', '.jsx', '.css', '.html', '/index.ts', '/index.js'];
        const base = `${dir}/${modulePath}`.replace(/\/\.\//g, '/');
        // Return without extension; store will create a stub File entry if not found
        for (const ext of exts) {
            if (base.endsWith(ext)) return base;
        }
        return base + '.ts'; // assume TS by default
    }
}