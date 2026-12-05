/** Inline elements that HTMLPurifier cuts at block boundaries. */
export class OsuInlineMarkup {
  private readonly openings: string[] = []
  private readonly closings: string[] = []
  private readonly mayReopen: boolean[] = []
  private closed = 0

  get depth(): number {
    return this.openings.length
  }

  reset(): void {
    this.openings.length = 0
    this.closings.length = 0
    this.mayReopen.length = 0
    this.closed = 0
  }

  inline(open: string, close: string, reopen: boolean, render: () => string): string {
    const depth = this.depth
    this.openings.push(open)
    this.closings.push(close)
    this.mayReopen.push(reopen)
    const body = render()
    const needsClose = reopen || depth >= this.closed
    this.openings.length = depth
    this.closings.length = depth
    this.mayReopen.length = depth
    this.closed = Math.min(this.closed, depth)
    return open + body + (needsClose ? close : '')
  }

  block(render: () => string): string {
    const count = this.depth
    let closers = ''
    for (let i = count - 1; i >= 0; i--) {
      if (i < this.closed && !this.mayReopen[i]) continue
      closers += this.closings[i]
    }
    this.closed = count
    let reopens = ''
    let reopenClosers = ''
    for (let i = 0; i < count; i++) {
      if (!this.mayReopen[i]) continue
      reopens += this.openings[i]
      reopenClosers = this.closings[i] + reopenClosers
    }
    return closers + reopens + render() + reopenClosers + reopens
  }
}
