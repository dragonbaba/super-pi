// Core TUI interfaces and classes

export { Marked, type Token, type Tokens } from "marked";
/** @internal Cache-only lifecycle protocol for built-in components outside the TUI package. */
export { GET_COMPONENT_RENDER_CACHE_CHILD, RELEASE_COMPONENT_RENDER_CACHE } from "./component-cache.ts";
// Autocomplete support
export {
	type AutocompleteItem,
	type AutocompleteProvider,
	type AutocompleteSuggestions,
	CombinedAutocompleteProvider,
	type SlashCommand,
} from "./autocomplete.ts";
// Components
export { Box } from "./components/box.ts";
export { DialogPages, DETAIL_WINDOW_STRIDE, detailWindowBoundary } from "./components/dialog-pages.ts";
export { CancellableLoader } from "./components/cancellable-loader.ts";
export { Editor, type EditorOptions, type EditorTheme } from "./components/editor.ts";
export { HStack } from "./components/h-stack.ts";
export { Image, type ImageOptions, type ImageTheme, type ImageTranscoder, setImageTranscoder } from "./components/image.ts";
export { Input } from "./components/input.ts";
export { Loader, type LoaderIndicatorOptions } from "./components/loader.ts";
export {
	type DefaultTextStyle,
	defaultMarkdownLinkUrl,
	Markdown,
	type MarkdownIncrementalFallbackReason,
	type MarkdownIncrementalMetrics,
	type MarkdownOptions,
	type MarkdownTheme,
} from "./components/markdown.ts";
export {
	RetainedContainer,
	RetainedItem,
	type RetainedContainerStats,
	type RetainedItemOptions,
	type RetainedRenderContext,
	type RetainedViewportIndexStats,
	type RetainedViewportRender,
} from "./components/retained-item.ts";
export { ScrollView, type ScrollViewOptions, type ScrollViewScrollbar } from "./components/scroll-view.ts";
export {
	isLineViewportComponent,
	getComponentsContentHeight,
	LINE_VIEWPORT_COMPONENT,
	renderComponentsViewport,
	type LineViewportComponent,
	type LineViewportMutationKind,
	type LineViewportMutationObservation,
	type LineViewportRender,
	ViewportContainer,
} from "./components/viewport-container.ts";
export {
	type SelectItem,
	SelectList,
	type SelectListLayoutOptions,
	type SelectListTheme,
	type SelectListTruncatePrimaryContext,
} from "./components/select-list.ts";
export { type SettingItem, SettingsList, type SettingsListTheme } from "./components/settings-list.ts";
export { Spacer } from "./components/spacer.ts";
export { Text } from "./components/text.ts";
export { TruncatedText } from "./components/truncated-text.ts";
export {
	type StackChild,
	type StackEntry,
	type StackEntryOptions,
	type StackOptions,
	VStack,
} from "./components/v-stack.ts";
// Editor component interface (for custom editors)
export type { EditorComponent } from "./editor-component.ts";
// Fuzzy matching
export { type FuzzyMatch, fuzzyFilter, fuzzyMatch } from "./fuzzy.ts";
// Keybindings
export {
	getKeybindings,
	type Keybinding,
	type KeybindingConflict,
	type KeybindingDefinition,
	type KeybindingDefinitions,
	type Keybindings,
	type KeybindingsConfig,
	KeybindingsManager,
	setKeybindings,
	TUI_KEYBINDINGS,
} from "./keybindings.ts";
// Keyboard input handling
export {
	decodeKittyPrintable,
	decodeTextInput,
	isKeyRelease,
	isKeyRepeat,
	isKittyProtocolActive,
	Key,
	type KeyEventType,
	type KeyId,
	matchesKey,
	parseKeyId,
	matchesParsedKey,
	parseKey,
	setKittyProtocolActive,
} from "./keys.ts";
// LaTeX rendering
export { type RenderLatexOptions, renderLatex } from "./latex.ts";
// Input buffering for batch splitting
export { PasteBuffer, MAX_PASTE_UNITS, type PasteEvent } from "./paste.ts";
export { StdinBuffer, type StdinBufferEventMap, type StdinBufferOptions } from "./stdin-buffer.ts";
// Terminal interface and implementations
export { ProcessTerminal, type Terminal, type TerminalFrameWriteCompletion } from "./terminal.ts";
export { formatProgramStatus, sanitizeProgramStatusMessage, type ProgramStatusState, type ProgramStatusKind } from "./program-status.ts";
export {
	TerminalFrameQueue,
	type TerminalFrameQueueOptions,
	type TerminalFrameQueueSnapshot,
	type TerminalFrameSink,
} from "./terminal-frame-queue.ts";
export { DEFAULT_TERMINAL_LIFECYCLE_TIMEOUT_MS } from "./tui.ts";
// Terminal colors
export {
	parseOsc11BackgroundColor,
	parseTerminalColorSchemeReport,
	type RgbColor,
	type TerminalColorScheme,
} from "./terminal-colors.ts";
// Terminal image support
export {
	allocateImageId,
	type CellDimensions,
	calculateImageRows,
	deleteAllKittyImages,
	deleteKittyImage,
	detectCapabilities,
	encodeITerm2,
	encodeKitty,
	getCapabilities,
	getCellDimensions,
	getGifDimensions,
	getImageDimensions,
	getJpegDimensions,
	getPngDimensions,
	getWebpDimensions,
	hyperlink,
	type ImageDimensions,
	type ImageProtocol,
	type ImageRenderOptions,
	imageFallback,
	renderImage,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
	type TerminalCapabilities,
} from "./terminal-image.ts";
export {
	type Component,
	Container,
	CURSOR_MARKER,
	FAKE_CURSOR_START,
	FAKE_CURSOR_END,
	compositeTuiLine,
	type Focusable,
	isFocusable,
	isViewportTUI,
	type OverlayAnchor,
	type OverlayHandle,
	type OverlayMargin,
	type OverlayOptions,
	type OverlayUnfocusOptions,
	releaseComponentRenderCaches,
	renderFakeCursor,
	type SizeValue,
	type TUI,
	type TuiInputListener,
	type TuiInputListenerResult,
	type TuiMode,
	type TuiStopOptions,
	VIEWPORT_TUI,
	type ViewportTUI,
} from "./tui.ts";
export { TuiAltScreen, type TuiAltScreenOptions } from "./tui-alt-screen.ts";
export { type TuiRenderMetrics, TuiRenderInstrumentation, utf8ByteLength } from "./render-instrumentation.ts";
// Utilities
export {
	getGraphemeSegmenter,
	graphemeWidth,
	getOsc8LinkAtColumn,
	isWhitespaceChar,
	sliceByColumn,
	stripTerminalSequences,
	truncateToWidth,
	truncatePanelText,
	ownedTerminalFragment,
	visibleWidth,
	wrapTextWithAnsi,
	wrapTextWithAnsiTail,
} from "./utils.ts";
