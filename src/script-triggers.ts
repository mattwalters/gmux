// The Apps Script code that installs a trigger, as fixed templates. The Apps
// Script API can't create a trigger: one is created by code running inside
// the script. This file is a lookup, not an author: a trigger type picks a
// template, and the function's name and the schedule are written into its
// holes after each has been checked against a closed set of shapes. It makes
// no request and decides nothing.
//
// The templates are ported from taylorwilsdon/google_workspace_mcp (MIT),
// gappsscript/apps_script_tools.py, `_generate_trigger_code_impl`. Where gmux
// differs: the function name must be a plain identifier and the schedule one
// of the values Apps Script accepts, so nothing a caller gives can add code
// of its own to the template; and the steps name gmux's tools.

export const TRIGGER_TYPES = [
	"time_minutes",
	"time_hours",
	"time_daily",
	"time_weekly",
	"on_open",
	"on_edit",
	"on_form_submit",
	"on_change",
] as const;
export type TriggerType = (typeof TRIGGER_TYPES)[number];

const MINUTES = ["1", "5", "10", "15", "30"];
const HOURS = ["1", "2", "4", "6", "8", "12"];
const WEEKDAYS = ["MONDAY", "TUESDAY", "WEDNESDAY", "THURSDAY", "FRIDAY", "SATURDAY", "SUNDAY"];

/** A function name that can stand in the templates: a plain JavaScript identifier. */
export function isTriggerFunctionName(name: string): boolean {
	return /^[A-Za-z_$][A-Za-z0-9_$]{0,99}$/.test(name);
}

export interface TriggerCode {
	/** Whether Apps Script runs it by name alone (`simple`) or it must be installed once by running a setup function. */
	kind: "simple" | "installable";
	/** The setup function to run once, for an installable trigger. */
	setupFunction?: string;
	/** The schedule value written into the template, for a time trigger. */
	schedule?: string;
	code: string;
}

export interface TriggerInvalid {
	invalid: string;
}

/** An installable trigger's setup function: remove any trigger already calling the handler, then create this one. */
function installable(setup: string, handler: string, notes: string[], what: string, builder: string[], logged: string) {
	return [
		"// Run this function ONCE to install the trigger",
		...notes,
		`function ${setup}() {`,
		"  // Delete existing triggers for this function first",
		"  const triggers = ScriptApp.getProjectTriggers();",
		"  triggers.forEach(trigger => {",
		`    if (trigger.getHandlerFunction() === '${handler}') {`,
		"      ScriptApp.deleteTrigger(trigger);",
		"    }",
		"  });",
		"",
		`  // Create new trigger - ${what}`,
		`  ScriptApp.newTrigger('${handler}')`,
		...builder.map((line) => `    ${line}`),
		"    .create();",
		"",
		`  Logger.log('Trigger created: ${handler} ${logged}');`,
		"}",
	].join("\n");
}

/** The template for one trigger type with its holes filled, or why what was given can't fill them. */
export function triggerCode(type: TriggerType, functionName: string, schedule?: string): TriggerCode | TriggerInvalid {
	if (!isTriggerFunctionName(functionName)) {
		return {
			invalid:
				"`function_name` must be a plain function name: letters, digits, `_` and `$`, not starting with a digit.",
		};
	}
	const pick = (allowed: string[], fallback: string, what: string): string | TriggerInvalid => {
		if (schedule === undefined || schedule === "") return fallback;
		const given = schedule.trim().toUpperCase();
		return allowed.includes(given) ? given : { invalid: `For ${type}, \`schedule\` is ${what}.` };
	};
	const f = functionName;
	switch (type) {
		case "on_open":
		case "on_edit": {
			if (schedule !== undefined && schedule !== "") {
				return { invalid: `\`schedule\` has no meaning for ${type}: a simple trigger runs when its event happens.` };
			}
			const [name, when] =
				type === "on_open"
					? ["onOpen", "when the document is opened"]
					: ["onEdit", "when a user edits the spreadsheet"];
			// A wrapper named for the function it calls would be a function that calls itself.
			if (f === name) {
				return {
					invalid: `A function named ${name} already is the ${type} simple trigger: Apps Script runs it by that name, and no other code is needed.`,
				};
			}
			return {
				kind: "simple",
				code: [
					`// Simple trigger - just rename your function to '${name}'`,
					`// This runs automatically ${when}`,
					`function ${name}(e) {`,
					`  ${f}();`,
					"}",
				].join("\n"),
			};
		}
		case "time_minutes": {
			const every = pick(MINUTES, "5", `a number of minutes: ${MINUTES.join(", ")}`);
			if (typeof every !== "string") return every;
			const setup = `createTimeTrigger_${f}`;
			return {
				kind: "installable",
				setupFunction: setup,
				schedule: every,
				code: installable(
					setup,
					f,
					[],
					`runs every ${every} minutes`,
					[".timeBased()", `.everyMinutes(${every})`],
					`will run every ${every} minutes`,
				),
			};
		}
		case "time_hours": {
			const every = pick(HOURS, "1", `a number of hours: ${HOURS.join(", ")}`);
			if (typeof every !== "string") return every;
			const setup = `createTimeTrigger_${f}`;
			return {
				kind: "installable",
				setupFunction: setup,
				schedule: every,
				code: installable(
					setup,
					f,
					[],
					`runs every ${every} hour(s)`,
					[".timeBased()", `.everyHours(${every})`],
					`will run every ${every} hour(s)`,
				),
			};
		}
		case "time_daily": {
			const hours = Array.from({ length: 24 }, (_, hour) => String(hour));
			const hour = pick(hours, "9", "an hour of the day, 0 to 23");
			if (typeof hour !== "string") return hour;
			const setup = `createDailyTrigger_${f}`;
			return {
				kind: "installable",
				setupFunction: setup,
				schedule: hour,
				code: installable(
					setup,
					f,
					[],
					`runs daily at ${hour}:00`,
					[".timeBased()", `.atHour(${hour})`, ".everyDays(1)"],
					`will run daily at ${hour}:00`,
				),
			};
		}
		case "time_weekly": {
			const day = pick(WEEKDAYS, "MONDAY", `a day of the week: ${WEEKDAYS.join(", ")}`);
			if (typeof day !== "string") return day;
			const setup = `createWeeklyTrigger_${f}`;
			return {
				kind: "installable",
				setupFunction: setup,
				schedule: day,
				code: installable(
					setup,
					f,
					[],
					`runs weekly on ${day}`,
					[".timeBased()", `.onWeekDay(ScriptApp.WeekDay.${day})`, ".atHour(9)"],
					`will run every ${day} at 9:00`,
				),
			};
		}
		case "on_form_submit":
		case "on_change": {
			if (schedule !== undefined && schedule !== "") {
				return { invalid: `\`schedule\` has no meaning for ${type}: it runs when its event happens.` };
			}
			const form = type === "on_form_submit";
			const setup = `${form ? "createFormSubmitTrigger" : "createChangeTrigger"}_${f}`;
			return {
				kind: "installable",
				setupFunction: setup,
				code: installable(
					setup,
					f,
					[
						form
							? "// This must be run from a script BOUND to the Google Form"
							: "// This must be run from a script BOUND to a Google Sheet",
					],
					form ? "runs when form is submitted" : "runs when spreadsheet changes",
					form
						? [".forForm(FormApp.getActiveForm())", ".onFormSubmit()"]
						: [".forSpreadsheet(SpreadsheetApp.getActive())", ".onChange()"],
					form ? "will run on form submit" : "will run on spreadsheet change",
				),
			};
		}
		default:
			return { invalid: "not a trigger type" };
	}
}
