/**
 * What a page written left to right hands from one node to the next about its
 * line breaks: how many newlines the last tag swallows (`[/notice]` takes the
 * one after it, `[/list]` two) and whether the current line has content.
 *
 * It is the only state one top-level node leaves for the next, so a render that
 * starts in the middle of the page is right exactly when it starts with the
 * carry the skipped nodes would have left (`settleSkipped` in `VNextRenderer`).
 */
export class VNextNewlineCarry {
  /** Newlines still owed to the last tag. `Infinity` after `[box=…]`. */
  budget = 0
  /**
   * The budget comes from a crossed closer, which draws nothing here but does
   * close a block in osu!. The line it closes ends, even though its newline is
   * swallowed.
   */
  crossed = false
  /** Something inline was drawn since the last break or block edge. */
  lineOpen = false

  /** Something that swallows nothing was drawn. */
  clear(): void {
    this.budget = 0
    this.crossed = false
  }

  /** A tag opened: its own edge replaces whatever came before it. */
  open(budget: number): void {
    if (budget === 0) return
    this.budget = budget
    this.crossed = false
  }

  /** A node closed and swallows `budget` newlines after it. */
  leave(budget: number): void {
    this.budget = budget
    this.crossed = false
  }

  /** A closer that draws nothing, but still swallows its newlines. */
  leaveDiscarded(budget: number, crossed: boolean): void {
    this.budget = budget
    this.crossed ||= crossed
  }

  /** A newline no tag can swallow: the line ends here. */
  release(): void {
    this.clear()
    this.lineOpen = false
  }

  /** One newline goes by. True when a tag swallowed it and it draws nothing. */
  take(): boolean {
    if (this.budget === 0) {
      this.release()
      return false
    }
    const endsLine = this.crossed && this.lineOpen
    this.budget--
    if (this.budget === 0) this.crossed = false
    if (endsLine) this.lineOpen = false
    return !endsLine
  }
}
