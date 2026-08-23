# Agent Pins

Agent Pins preserves a user's chosen Herdr agent sessions at the top of the Agents sidebar without changing Herdr core.

## Language

**Pin**:
A durable user preference that keeps one Agent Session ahead of unpinned sessions. Focus, activity, and read state do not remove it.
_Avoid_: Favorite, bookmark, unread

**Agent Session**:
One detected coding-agent conversation identified by Herdr session evidence, independent of the pane currently presenting it.
_Avoid_: Pane, terminal, row

**Pin Rank**:
The stable user-controlled position of a Pin among all Pins.
_Avoid_: Recency, priority, score

**Binding**:
The association between a stored Pin and the currently detected Agent Session that represents it.
_Avoid_: Selection, focus

**Projection**:
The temporary Herdr Agent view and metadata derived from the stored Pins. It is disposable and can be rebuilt from Pin state.
_Avoid_: Pin state, configuration
