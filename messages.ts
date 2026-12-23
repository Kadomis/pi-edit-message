// The plugin's texts people read: the edit controls and why an action was refused.

import { editMessagePlugin } from "./plugin.ts";

export const messages = editMessagePlugin.messages({
	en: {
		cancel: "Cancel",
		edit: "Edit",
		editNote: "Sending this edit will replace the reply and remove later messages from this chat.",
		editMessage: "Edit message",
		copyMessage: "Copy message",
		copied: "Copied",
		nothingToEdit: "There's no message to edit yet.",
		mainOnly: "Only the main conversation can be edited.",
		ended: "This session has ended.",
		noConversation: "That conversation isn't here any more.",
	},
	de: {
		cancel: "Abbrechen",
		edit: "Bearbeiten",
		editNote:
			"Wenn du diese Bearbeitung sendest, wird die Antwort ersetzt und spätere Nachrichten werden aus diesem Chat entfernt.",
		editMessage: "Nachricht bearbeiten",
		copyMessage: "Nachricht kopieren",
		copied: "Kopiert",
		nothingToEdit: "Es gibt noch keine Nachricht zum Bearbeiten.",
		mainOnly: "Nur die Hauptunterhaltung kann bearbeitet werden.",
		ended: "Diese Sitzung ist beendet.",
		noConversation: "Diese Unterhaltung gibt es nicht mehr.",
	},
});
