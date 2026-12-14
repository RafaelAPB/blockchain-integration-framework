import { copyArtifact } from "../evidence/artifact-copy";
import { SignedView, viewHeaderDigest } from "./ledger-reader";

/** Run-scoped mailboxes, separate from the public, header-only log. */
export interface IViewTransport {
  sendView(to: string, view: SignedView, budgetMs: number): Promise<void>;
  requestView(
    holderId: string,
    headerDigest: string,
    budgetMs: number,
  ): Promise<SignedView | null>;
}

/** A retrieved opening and the mailbox that supplied it (not a signature). */
export interface IViewOpening {
  readonly headerDigest: string;
  readonly holderId: string;
  readonly view: SignedView;
}

/** In-process only. Neither openings nor delivery survive process failure. */
export class InMemoryViewTransport implements IViewTransport {
  private readonly mailboxes = new Map<string, Map<string, SignedView>>();

  public async sendView(
    to: string,
    view: SignedView,
    budgetMs: number,
  ): Promise<void> {
    if (!(budgetMs > 0) || !Number.isFinite(budgetMs)) {
      return;
    }
    const mailbox = this.mailboxes.get(to) ?? new Map<string, SignedView>();
    const digest = viewHeaderDigest(view.header);
    if (!mailbox.has(digest)) {
      mailbox.set(digest, copyArtifact(view));
    }
    this.mailboxes.set(to, mailbox);
  }

  public async requestView(
    holderId: string,
    headerDigest: string,
    budgetMs: number,
  ): Promise<SignedView | null> {
    if (!(budgetMs > 0) || !Number.isFinite(budgetMs)) {
      return null;
    }
    return copyArtifact(
      this.mailboxes.get(holderId)?.get(headerDigest) ?? null,
    );
  }
}
