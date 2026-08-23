# Project Pins through the plugin view API

The plugin stores Pins as its own durable state and projects them through custom metadata tokens plus `agent.view.set`; it does not patch Herdr core or edit the user's Herdr configuration. This preserves an installable plugin boundary and makes the projection recoverable, at the cost of sharing Herdr's single active custom Agent view with other view-owning plugins. The plugin releases that view when no Pins remain and documents the compatibility limit.
