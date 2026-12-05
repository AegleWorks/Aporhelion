import type { OsuListCarrier, OsuPairingOptions, OsuTitleEvent } from './osuPairing'

export type OsuPairingEvents = Required<Pick<OsuPairingOptions, 'titleEvents' | 'listCarriers' | 'listHeadItems'>>

export function hasOsuPairingEvents(events: OsuPairingEvents): boolean {
  return events.titleEvents.size > 0 || events.listCarriers.size > 0 || events.listHeadItems.size > 0
}

export function crossesOsuListSeam(events: OsuPairingEvents | null, cut: number): boolean {
  return overlapsOsuListDependency(events, cut, cut)
}

export function overlapsOsuListDependency(events: OsuPairingEvents | null, start: number, end: number): boolean {
  if (!events) return false
  for (const lists of [events.listCarriers, events.listHeadItems]) {
    for (const [anchor, { headStart }] of lists) {
      if (headStart < end && anchor >= start) return true
    }
  }
  return false
}

export function overlapsOsuPairingEvents(events: OsuPairingEvents | null, start: number, end: number): boolean {
  if (!events) return false
  for (const anchor of events.titleEvents.keys()) {
    if (start <= anchor && anchor < end) return true
  }
  return overlapsOsuListDependency(events, start, end)
}

/** Rebase metadata after a certified prose edit. The title token itself and
 * the list dependencies are outside the edited span. */
export function shiftOsuPairingEvents(
  events: OsuPairingEvents, from: number, delta: number, listOrder?: OsuListCarrier,
): OsuPairingEvents {
  const shift = (at: number) => at < from ? at : at + delta
  const titleEvents = new Map<number, OsuTitleEvent[]>()
  for (const [anchor, title] of events.titleEvents) {
    titleEvents.set(shift(anchor), shift(anchor) === anchor ? title : title.map(event => ({ ...event, pos: shift(event.pos) })))
  }
  function shiftLists(lists: ReadonlyMap<number, OsuListCarrier>): Map<number, OsuListCarrier> {
    const moved = new Map<number, OsuListCarrier>()
    for (const [anchor, list] of lists) {
      const ordered = listOrder?.headStart === list.headStart ? listOrder.ordered : list.ordered
      moved.set(shift(anchor), { ordered, headStart: shift(list.headStart) })
    }
    return moved
  }
  return { titleEvents, listCarriers: shiftLists(events.listCarriers), listHeadItems: shiftLists(events.listHeadItems) }
}

export interface OsuPairingChange {
  readonly previous: OsuPairingEvents | null
  readonly current: OsuPairingEvents | null
  /** The single text span replaced between the two revisions. */
  readonly edit: readonly [start: number, oldEnd: number, newEnd: number]
}

/** Paired tokens alone can't certify a suffix. A title can acquire a new
 * div event, or a list anchor can be reassigned to a different head, while
 * the tokens at that anchor remain identical. Compare both revisions. */
export function expandOsuPairingWindow(
  { previous, current, edit }: OsuPairingChange,
  oldLength: number, newLength: number, start: number, suffix: number,
): { start: number; suffix: number } {
  const [editStart, oldEnd, newEnd] = edit

  function scan(events: OsuPairingEvents | null, other: OsuPairingEvents | null, length: number, hereEnd: number, thereEnd: number) {
    if (!events) return
    const translate = (at: number) => at < editStart ? at : at >= hereEnd ? at + thereEnd - hereEnd : -1
    function include(from: number, lastAnchor: number): void {
      start = Math.min(start, from)
      suffix = Math.min(suffix, length - lastAnchor - 1)
    }
    for (const [anchor, title] of events.titleEvents) {
      const otherAnchor = translate(anchor)
      const match = other?.titleEvents.get(otherAnchor)
      if (!match || title.length !== match.length || title.some((event, i) =>
        event.tag !== match[i].tag || event.open !== match[i].open ||
        event.pos - anchor !== match[i].pos - otherAnchor)) include(anchor, anchor)
    }
    function scanLists(lists: ReadonlyMap<number, OsuListCarrier>, otherLists?: ReadonlyMap<number, OsuListCarrier>): void {
      for (const [anchor, list] of lists) {
        const match = otherLists?.get(translate(anchor))
        if (!match || match.headStart !== translate(list.headStart) || match.ordered !== list.ordered ||
          (list.headStart < length - suffix && anchor >= start)) include(list.headStart, anchor)
      }
    }
    scanLists(events.listCarriers, other?.listCarriers)
    scanLists(events.listHeadItems, other?.listHeadItems)
  }

  scan(previous, current, oldLength, oldEnd, newEnd)
  scan(current, previous, newLength, newEnd, oldEnd)
  return { start, suffix }
}
