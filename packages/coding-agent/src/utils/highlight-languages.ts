import { createRequire } from "node:module";
import { setImmediate as yieldToInput } from "node:timers/promises";
import hljs from "highlight.js/lib/core.js";

// highlight.js 10.7.3 registers in dependency order. Keep this fixed input independent
// of Markdown fence names. The startup test compares the whole registry with lib/index.
const LANGUAGE_NAMES = [
	"1c", "abnf", "accesslog", "actionscript", "ada", "angelscript", "apache", "applescript", "arcade",
	"arduino", "armasm", "xml", "asciidoc", "aspectj", "autohotkey", "autoit", "avrasm", "awk", "axapta",
	"bash", "basic", "bnf", "brainfuck", "c-like", "c", "cal", "capnproto", "ceylon", "clean", "clojure",
	"clojure-repl", "cmake", "coffeescript", "coq", "cos", "cpp", "crmsh", "crystal", "csharp", "csp", "css",
	"d", "markdown", "dart", "delphi", "diff", "django", "dns", "dockerfile", "dos", "dsconfig", "dts",
	"dust", "ebnf", "elixir", "elm", "ruby", "erb", "erlang-repl", "erlang", "excel", "fix", "flix", "fortran",
	"fsharp", "gams", "gauss", "gcode", "gherkin", "glsl", "gml", "go", "golo", "gradle", "groovy", "haml",
	"handlebars", "haskell", "haxe", "hsp", "htmlbars", "http", "hy", "inform7", "ini", "irpf90", "isbl",
	"java", "javascript", "jboss-cli", "json", "julia", "julia-repl", "kotlin", "lasso", "latex", "ldif",
	"leaf", "less", "lisp", "livecodeserver", "livescript", "llvm", "lsl", "lua", "makefile", "mathematica",
	"matlab", "maxima", "mel", "mercury", "mipsasm", "mizar", "perl", "mojolicious", "monkey", "moonscript",
	"n1ql", "nginx", "nim", "nix", "node-repl", "nsis", "objectivec", "ocaml", "openscad", "oxygene", "parser3",
	"pf", "pgsql", "php", "php-template", "plaintext", "pony", "powershell", "processing", "profile", "prolog",
	"properties", "protobuf", "puppet", "purebasic", "python", "python-repl", "q", "qml", "r", "reasonml",
	"rib", "roboconf", "routeros", "rsl", "ruleslanguage", "rust", "sas", "scala", "scheme", "scilab", "scss",
	"shell", "smali", "smalltalk", "sml", "sqf", "sql_more", "sql", "stan", "stata", "step21", "stylus",
	"subunit", "swift", "taggerscript", "yaml", "tap", "tcl", "thrift", "tp", "twig", "typescript", "vala",
	"vbnet", "vbscript", "vbscript-html", "verilog", "vhdl", "vim", "x86asm", "xl", "xquery", "zephir",
];
const SLICE_MS = 4;
type Factory = Parameters<typeof hljs.registerLanguage>[1];

function prepare(name: string, factory: Factory): Factory {
	// HTMLBars queries Handlebars during registration. The only other dependency
	// lookup is c-like, whose C and C++ grammars are already eager.
	if (name === "htmlbars") return factory;
	let prepared: ReturnType<Factory> | undefined = factory(hljs);
	// One factory per installed language. Registration consumes the prepared tree.
	// highlight.js retains this factory for rawDefinition(), which needs a fresh tree.
	return function definition(api) {
		if (!prepared) return factory(api);
		const grammar = prepared;
		prepared = undefined;
		return grammar;
	};
}

export async function loadHighlightLanguages(): Promise<void> {
	// Yield after the first frame, then let input and terminal completions through
	// between slices. Do not expose an incomplete registry to renderers or workers.
	await yieldToInput();
	// Resolve the package once. Searching from the nested agent directory for
	// every grammar adds a full node_modules walk to every file on Windows.
	const requireLanguage = createRequire(createRequire(import.meta.url).resolve("highlight.js/lib/index.js"));
	const definitions: Factory[] = [];
	let deadline = performance.now() + SLICE_MS;
	for (let i = 0; i < LANGUAGE_NAMES.length; i++) {
		const name = LANGUAGE_NAMES[i]!;
		definitions.push(prepare(name, requireLanguage(`./languages/${name}.js`)));
		if (performance.now() >= deadline) {
			await yieldToInput();
			deadline = performance.now() + SLICE_MS;
		}
	}
	for (let i = 0; i < LANGUAGE_NAMES.length; i++) hljs.registerLanguage(LANGUAGE_NAMES[i]!, definitions[i]!);
}
