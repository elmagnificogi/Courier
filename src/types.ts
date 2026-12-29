export type BridgeMode = "ask" | "code" | "plan" | "debug";

export type SupportStatus = "official" | "best-effort" | "unsupported-contract";

export interface ContextReading {
  percent: number | null;
  confidence: number;
  source: "dom" | "hover-ocr" | "unavailable";
  note?: string;
}

export interface BridgeResponse {
  text: string;
  metadata?: Record<string, string | number | boolean | null>;
}

export interface AgentProgressEvent {
  phase: "thinking" | "waiting" | "working";
  text: string;
  content?: string;
  /** Ordered, visible activity headers and assistant text for live IM previews. */
  display?: string;
}

export interface SendPromptOptions {
  /** Called only when the adapter is about to hand off to the IDE. */
  onSubmitting?: () => void;
  onResult?: (response: BridgeResponse) => void;
  beforeSubmit?: (client: import("./cdp/BaseCdpClient").ClientDomains) => Promise<void>;
  preferAttachmentComposer?: boolean;
  attachmentKind?: "photo" | "document";
  attachmentFileName?: string;
  onProgress?: (event: AgentProgressEvent) => void | Promise<void>;
  signal?: AbortSignal;
}
