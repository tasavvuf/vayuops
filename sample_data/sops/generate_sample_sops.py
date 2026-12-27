#!/usr/bin/env python3
"""Generate the four synthetic sample SOP PDFs used by the RAG demo.

Run from the repo root with the ai-service environment so reportlab is available:

    uv run --project apps/ai-service python sample_data/sops/generate_sample_sops.py

Every document says clearly on page 1 that it is a synthetic sample written for
VayuOps demo and testing, not an approved operating procedure.
"""

from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path
from typing import Any

from reportlab.lib import colors
from reportlab.lib.enums import TA_LEFT
from reportlab.lib.pagesizes import A4
from reportlab.lib.styles import ParagraphStyle, getSampleStyleSheet
from reportlab.lib.units import mm
from reportlab.platypus import (
    KeepTogether,
    Paragraph,
    SimpleDocTemplate,
    Spacer,
    Table,
    TableStyle,
)

OUTPUT_DIR = Path(__file__).resolve().parent
AUTHOR = "VayuOps synthetic sample data"
NOTICE = (
    "SYNTHETIC SAMPLE SOP - FOR DEMO AND TESTING ONLY. This document was written "
    "for the VayuOps portfolio demo. It is not an approved operating procedure and "
    "must not be used for real port, fleet, or solar operations."
)


def _styles() -> dict[str, ParagraphStyle]:
    base = getSampleStyleSheet()
    return {
        "title": ParagraphStyle(
            "SopTitle",
            parent=base["Title"],
            fontName="Helvetica-Bold",
            fontSize=18,
            leading=22,
            textColor=colors.HexColor("#1c1c1c"),
            alignment=TA_LEFT,
            spaceAfter=4,
        ),
        "meta": ParagraphStyle(
            "SopMeta",
            parent=base["Normal"],
            fontName="Helvetica",
            fontSize=8.5,
            leading=11,
            textColor=colors.HexColor("#555555"),
            spaceAfter=10,
        ),
        "notice": ParagraphStyle(
            "SopNotice",
            parent=base["Normal"],
            fontName="Helvetica-Oblique",
            fontSize=8.5,
            leading=11.5,
            textColor=colors.HexColor("#3d3324"),
        ),
        "h1": ParagraphStyle(
            "SopH1",
            parent=base["Heading1"],
            fontName="Helvetica-Bold",
            fontSize=12.5,
            leading=16,
            textColor=colors.HexColor("#1c1c1c"),
            spaceBefore=12,
            spaceAfter=5,
            keepWithNext=1,
        ),
        "h2": ParagraphStyle(
            "SopH2",
            parent=base["Heading2"],
            fontName="Helvetica-Bold",
            fontSize=10.5,
            leading=14,
            textColor=colors.HexColor("#2f3b45"),
            spaceBefore=9,
            spaceAfter=3,
            keepWithNext=1,
        ),
        "body": ParagraphStyle(
            "SopBody",
            parent=base["Normal"],
            fontName="Helvetica",
            fontSize=9.5,
            leading=13.2,
            textColor=colors.HexColor("#202020"),
            spaceAfter=5,
        ),
        "bullet": ParagraphStyle(
            "SopBullet",
            parent=base["Normal"],
            fontName="Helvetica",
            fontSize=9.5,
            leading=13.2,
            textColor=colors.HexColor("#202020"),
            leftIndent=14,
            bulletIndent=3,
            spaceAfter=3,
        ),
    }


def _footer(canvas: Any, doc: Any) -> None:
    canvas.saveState()
    width, _height = A4
    canvas.setStrokeColor(colors.HexColor("#b9b2a6"))
    canvas.setLineWidth(0.5)
    canvas.line(doc.leftMargin, 15 * mm, width - doc.rightMargin, 15 * mm)
    canvas.setFont("Helvetica", 8)
    canvas.setFillColor(colors.HexColor("#666666"))
    canvas.drawString(doc.leftMargin, 10.5 * mm, "Synthetic sample SOP | VayuOps demo data")
    canvas.drawRightString(width - doc.rightMargin, 10.5 * mm, f"Page {doc.page}")
    canvas.restoreState()


def _notice_box(styles: dict[str, ParagraphStyle]) -> Table:
    table = Table([[Paragraph(NOTICE, styles["notice"])]], colWidths=[168 * mm])
    table.setStyle(
        TableStyle(
            [
                ("BACKGROUND", (0, 0), (-1, -1), colors.HexColor("#f4efe4")),
                ("BOX", (0, 0), (-1, -1), 0.6, colors.HexColor("#c8b99c")),
                ("LEFTPADDING", (0, 0), (-1, -1), 8),
                ("RIGHTPADDING", (0, 0), (-1, -1), 8),
                ("TOPPADDING", (0, 0), (-1, -1), 6),
                ("BOTTOMPADDING", (0, 0), (-1, -1), 6),
            ]
        )
    )
    return table


def _section_story(
    section: dict[str, Any],
    styles: dict[str, ParagraphStyle],
) -> list[Any]:
    level = section["level"]
    style = styles["h1"] if level == 1 else styles["h2"]
    story: list[Any] = [Paragraph(section["heading"], style)]
    for block in section["blocks"]:
        if isinstance(block, dict):
            story.extend(_section_story(block, styles))
        elif isinstance(block, str):
            story.append(Paragraph(block, styles["body"]))
        elif block[0] == "bullets":
            for item in block[1]:
                story.append(Paragraph(item, styles["bullet"], bulletText="-"))
        elif block[0] == "keep":
            story.append(
                KeepTogether([Paragraph(item, styles["body"]) for item in block[1]])
            )
        else:
            raise ValueError(f"unknown block type: {block[0]}")
    return story


def build_pdf(
    path: Path,
    *,
    title: str,
    code: str,
    revision: str,
    sections: Sequence[dict[str, Any]],
) -> Path:
    styles = _styles()
    doc = SimpleDocTemplate(
        str(path),
        pagesize=A4,
        leftMargin=21 * mm,
        rightMargin=21 * mm,
        topMargin=20 * mm,
        bottomMargin=22 * mm,
        title=title,
        author=AUTHOR,
        subject=f"{code} synthetic sample SOP for VayuOps demo and testing",
        creator="VayuOps sample_data/sops/generate_sample_sops.py",
    )
    story: list[Any] = [
        Paragraph(title, styles["title"]),
        Paragraph(
            f"{code} | Revision {revision} | Owner: Synthetic Demo Operations | "
            "Review cycle: 12 months",
            styles["meta"],
        ),
        _notice_box(styles),
        Spacer(1, 10),
    ]
    for section in sections:
        story.extend(_section_story(section, styles))
    doc.build(story, onFirstPage=_footer, onLaterPages=_footer)
    return path


def _h1(heading: str, *blocks: Any) -> dict[str, Any]:
    return {"level": 1, "heading": heading, "blocks": list(blocks)}


def _h2(heading: str, *blocks: Any) -> dict[str, Any]:
    return {"level": 2, "heading": heading, "blocks": list(blocks)}


def _bullets(*items: str) -> tuple[str, list[str]]:
    return ("bullets", list(items))


def port_high_wind() -> dict[str, Any]:
    return {
        "filename": "port_high_wind_sop.pdf",
        "title": "Port High Wind Operations SOP",
        "code": "SOP-OPS-001",
        "revision": "3.1",
        "sections": [
            _h1(
                "1. Purpose and scope",
                "This procedure tells marine terminal and container yard teams when to "
                "restrict crane work, tie down equipment, and close berths as wind rises. "
                "It applies to ship-to-shore gantry cranes, rubber-tyred gantry cranes, "
                "empty-container handlers, and exposed quay areas.",
                "The duty shift supervisor owns this procedure during a wind event. The "
                "Port Control desk records every level change in the berth log with the "
                "time, the measured gust, and the name of the person who declared it.",
            ),
            _h1(
                "2. Warning levels and thresholds",
                "Wind readings come from the highest anemometer on the berth and from the "
                "site weather feed. A level is declared when either the sustained wind or "
                "the gust threshold is met for two consecutive readings five minutes apart.",
            ),
            _h2(
                "2.1 Watch level (Wind Watch)",
                "Declare Wind Watch when sustained wind reaches 40 km/h or gusts reach "
                "55 km/h. At this level, lashing checks are doubled, loose dunnage and "
                "empty pallets are removed from the quay, and the shift supervisor calls "
                "the crane maintenance desk to confirm tie-down kits are staged.",
            ),
            _h2(
                "2.2 CRANE-L2 suspension level",
                "Declare CRANE-L2 when sustained wind reaches 50 km/h or gusts reach "
                "60 km/h, or when a coastal storm warning is active within 150 km of the "
                "terminal. CRANE-L2 suspends all vessel crane lifts. Yard gantry cranes may "
                "continue stacking containers below 15 m height if the yard supervisor "
                "confirms a clear travel path.",
            ),
            _h2(
                "2.3 CRANE-L3 closure level",
                "Declare CRANE-L3 when gusts reach 90 km/h, lightning is detected within "
                "10 km, or Port Control orders a full berth closure. CRANE-L3 stops all "
                "crane and quay operations, clears personnel from the boom radius, and "
                "closes the affected berths to vessel approach.",
            ),
            _h1(
                "3. Crane tie-down procedure",
                "When CRANE-L2 is declared, the crane team completes the following steps "
                "for every gantry crane exposed to the wind:",
                _bullets(
                    "Finish or safely land any suspended load before moving the crane. Do "
                    "not leave a container or spreader hanging from the hoist.",
                    "Raise the boom and lower it into the stowed position, then engage the "
                    "boom latch and rail clamps at both waterside and landside legs.",
                    "Fit tie-down turnbuckles at all four corners and tension them to the "
                    "mark stamped on the turnbuckle barrel. Complete all four tie-downs "
                    "within 45 minutes of the CRANE-L2 declaration.",
                    "Park the trolley over the landside leg, set the brake, and switch the "
                    "crane to storm mode at the main disconnect.",
                    "Record the tie-down completion time, wind speed, gust speed, and "
                    "technician initials in the berth log. Send a photo of each corner to "
                    "the crane maintenance desk.",
                ),
                "At CRANE-L3, repeat the tie-down check even if CRANE-L2 was already in "
                "place. A crane that cannot complete tie-down within 45 minutes must be "
                "moved to the sheltered laydown area or reported to the Duty Port Manager "
                "as an exception.",
            ),
            _h1(
                "4. Berthing and yard restrictions",
                "At CRANE-L2, stop cargo operations on the affected berth and release "
                "line-handling crews only after the vessel master confirms mooring lines "
                "are doubled. At CRANE-L3, close the berth and move the vessel to the "
                "outer anchorage when the harbour master gives clearance.",
                _bullets(
                    "Stack empty containers no higher than three tiers in exposed rows.",
                    "Move refrigerated containers to grounded plugs and confirm reefer "
                    "temperatures every 30 minutes.",
                    "Secure gangways, forklifts, and yard tractors in marked laydown zones.",
                ),
            ),
            _h1(
                "5. Escalation and contacts",
                "Report a CRANE-L2 declaration to Port Control within 10 minutes and to the "
                "Duty Port Manager within 15 minutes. Escalate to CRANE-L3 immediately when "
                "gusts reach 90 km/h or a crane tie-down is incomplete.",
                _bullets(
                    "Port Control (synthetic demo): VHF Channel 12, phone +91-22-5550-0101.",
                    "Duty Port Manager (synthetic demo): +91-22-5550-0102.",
                    "Regional Marine Operations Manager (synthetic demo): +91-22-5550-0103.",
                    "Crane Maintenance Desk (synthetic demo): extension 4410.",
                ),
                "The Duty Port Manager approves berth reopening after CRANE-L3. Reopening "
                "requires gusts below 50 km/h for 30 minutes, a documented tie-down release "
                "inspection, and a briefing to the next shift.",
            ),
        ],
    }


def fleet_flood_rerouting() -> dict[str, Any]:
    return {
        "filename": "fleet_flood_rerouting_sop.pdf",
        "title": "Fleet Flood Rerouting and Staging SOP",
        "code": "SOP-FLT-002",
        "revision": "2.4",
        "sections": [
            _h1(
                "1. Purpose and scope",
                "This procedure covers regional truck fleets when heavy rain, highway "
                "flooding, or low visibility interrupts planned routes. It sets trigger "
                "thresholds, names alternate staging depots, and defines how perishable "
                "cargo is protected while routes are reassessed.",
                "The Fleet Operations Controller owns the decision to hold, reroute, or "
                "return a vehicle. Drivers follow controller instructions and never enter "
                "standing water on an unverified road.",
            ),
            _h1(
                "2. Flood trigger thresholds",
                "Declare FLOOD-R2 rerouting when any of the following conditions is "
                "reported on the planned route:",
                _bullets(
                    "Rainfall of 25 mm per hour or 45 mm within any 3-hour period.",
                    "Standing water above 150 mm on an open highway, or above 100 mm at a "
                    "marked underpass.",
                    "Visibility below 500 m from heavy rain or fog at the dispatch window.",
                    "An official road closure or police advisory covering any segment of "
                    "the planned route.",
                ),
                "When rainfall is between 15 and 25 mm per hour, declare FLOOD-R1 hold and "
                "ask drivers to reduce speed by 20 km/h and increase following distance to "
                "four seconds. Do not dispatch new vehicles into a FLOOD-R2 corridor.",
            ),
            _h1(
                "3. Route assessment and alternate corridors",
                "The controller checks two alternate corridors before releasing a reroute. "
                "Each corridor must have an official traffic camera or a driver report "
                "less than 30 minutes old.",
                _h2(
                    "3.1 Reroute codes",
                    "Use code FLOOD-R2A for the inland bypass and FLOOD-R2B for the coastal "
                    "corridor. Choose the inland bypass when the coastal corridor has a "
                    "gust or wave advisory. Record the chosen code on the dispatch ticket "
                    "and send the new route to the driver app.",
                ),
                _h2(
                    "3.2 Vehicle restrictions",
                    "Do not send articulated trailers, low-bed trailers, or vehicles over "
                    "16 tonnes onto an unverified underpass or a road with standing water. "
                    "Reefer trailers stay on hard-surface corridors only.",
                ),
            ),
            _h1(
                "4. Depot staging and perishable cargo",
                "Two staging depots accept delayed loads: Northgate Depot and Riverside "
                "Depot. Northgate is the default for dry freight and has 40 trailer bays. "
                "Riverside has 18 powered reefer bays and is the default for perishable "
                "cargo.",
                _bullets(
                    "Reefer setpoints stay between 2 degrees C and 8 degrees C for produce "
                    "and between -18 degrees C and -20 degrees C for frozen cargo.",
                    "Perishable cargo may wait at a staging depot for up to 6 hours before "
                    "the controller escalates to the customer service manager.",
                    "After 6 hours, either confirm a safe onward route, arrange a "
                    "cross-dock, or return the load to the origin shipper with a written "
                    "delay notice.",
                    "Keep reefer doors closed during staging and record the temperature at "
                    "arrival and every 2 hours.",
                ),
                "Drivers must not park on highway shoulders, under overpasses, or in river "
                "bottoms during a FLOOD-R2 event. If a driver cannot reach a staging depot "
                "safely, direct the vehicle to the nearest police-designated high ground.",
            ),
            _h1(
                "5. Driver communication and escalation",
                "Send the first reroute notice to drivers within 10 minutes of declaring "
                "FLOOD-R2. Ask for a status reply within 5 minutes. Escalate to the "
                "regional transport manager when any vehicle is out of contact for 15 "
                "minutes, when water is inside a trailer, or when a driver reports an "
                "injury.",
                _bullets(
                    "Fleet Operations Controller (synthetic demo): +91-79-5550-0201.",
                    "Regional Transport Manager (synthetic demo): +91-79-5550-0202.",
                    "Northgate Depot dispatcher (synthetic demo): +91-79-5550-0203.",
                    "Riverside Reefer Desk (synthetic demo): +91-79-5550-0204.",
                ),
            ),
        ],
    }


def solar_heat_dust() -> dict[str, Any]:
    return {
        "filename": "solar_heat_dust_sop.pdf",
        "title": "Solar Plant Heat and Dust Response SOP",
        "code": "SOP-SOL-003",
        "revision": "1.9",
        "sections": [
            _h1(
                "1. Purpose and scope",
                "This procedure covers inverter derating, dust-storm response, and module "
                "washdown scheduling for utility-scale solar sites. Heat and dust reduce "
                "yield and can damage equipment when modules are washed at the wrong time "
                "of day.",
                "The Site Control Room Operator monitors ambient temperature, module "
                "backsheet temperature, soiling loss, visibility, and grid dispatch "
                "instructions. The Plant Manager approves any full-site shutdown.",
            ),
            _h1(
                "2. Heat derating thresholds",
                _bullets(
                    "DERATE-H1: Declare when ambient temperature reaches 42 degrees C or "
                    "average module backsheet temperature reaches 65 degrees C. Limit "
                    "inverters to 80 percent of rated active power.",
                    "DERATE-H2: Declare when ambient temperature reaches 45 degrees C or "
                    "module backsheet temperature reaches 75 degrees C. Limit inverters to "
                    "60 percent and move outdoor thermal inspections to shaded tasks.",
                    "Record the start time of every derating step and the irradiance in "
                    "W/m2 in the daily operations log.",
                ),
                "Do not disable inverter cooling fans to chase peak output. If an inverter "
                "reports an over-temperature trip, keep it offline until the backsheet and "
                "heatsink are below 55 degrees C.",
            ),
            _h1(
                "3. Dust storm and soiling response",
                "Dust storms cut generation in two ways: airborne dust drops visibility "
                "and deposits a layer on the glass. Declare DUST-D2 when visibility falls "
                "to 500 m or below, OR when the measured soiling loss exceeds 8 percent.",
                _bullets(
                    "At DUST-D2, stop all non-essential outdoor work and keep staff inside "
                    "the control building or site vehicles.",
                    "Ask the grid operator whether to hold the current schedule or reduce "
                    "output to the available forecast.",
                    "Inspect air filters at the next daylight window. Replace filters when "
                    "the differential pressure alarm is active.",
                    "Schedule cleaning only after the dust front has passed and visibility "
                    "is above 2 km.",
                ),
            ),
            _h1(
                "4. Thermal washdown scheduling",
                "Never spray water on hot modules. Thermal shock can crack glass and "
                "damage backsheets. Schedule washdowns only when ambient temperature is "
                "below 35 degrees C and module backsheet temperature is below 45 degrees C, "
                "preferably before 09:00 or after 17:00 local time.",
                _bullets(
                    "Check the weather forecast for wind below 25 km/h before starting a "
                    "wash crew. Stop if wind gusts exceed 35 km/h.",
                    "Use demineralized water for the final rinse. Keep nozzles at least "
                    "300 mm from the glass surface.",
                    "Isolate the affected inverter block and follow lockout rules before "
                    "any crew enters a tracker row.",
                    "Record water volume, block numbers, start time, and backsheet "
                    "temperature in the washdown log.",
                ),
            ),
            _h1(
                "5. Grid notification and contacts",
                "Call the grid dispatch desk within 15 minutes when a derating step, dust "
                "event, or inverter trip reduces available capacity by 20 percent or more. "
                "Use the plant code SOL-GJ-01 and state the current available MW.",
                _bullets(
                    "Site Control Room (synthetic demo): +91-22-5550-0301.",
                    "Plant Manager (synthetic demo): +91-22-5550-0302.",
                    "Grid Dispatch Desk (synthetic demo): +91-22-5550-0303.",
                    "Module Maintenance Lead (synthetic demo): extension 5120.",
                ),
                "A full-site shutdown requires Plant Manager approval. If the grid operator "
                "orders a curtailment, follow the dispatch instruction and log the order "
                "number, even when the cause is not weather.",
            ),
        ],
    }


def incident_comms() -> dict[str, Any]:
    return {
        "filename": "incident_comms_escalation_sop.pdf",
        "title": "Incident Communications and Escalation SOP",
        "code": "SOP-INC-004",
        "revision": "4.0",
        "sections": [
            _h1(
                "1. Purpose and scope",
                "This procedure defines how VayuOps-style operations teams classify "
                "incidents, meet notification timelines, and decide when an automated "
                "alert may go out on its own versus when a manager must sign off first.",
                "The on-call operator owns the first notification. The duty manager owns "
                "any external message or webhook approval for severity 2 and above.",
            ),
            _h1(
                "2. Severity matrix",
                "Use the highest severity that matches any condition. When in doubt, "
                "choose the higher severity and downgrade later with a written note.",
                _bullets(
                    "SEV-1 Critical: risk to life, site-wide shutdown, or a berth and "
                    "crane closure expected to last more than 12 hours.",
                    "SEV-2 High: partial site shutdown, a single berth or depot blocked, "
                    "or a forecast that breaches site watch thresholds within 6 hours.",
                    "SEV-3 Moderate: weather watch or degraded sensor feed with no "
                    "immediate impact on safe operations.",
                    "SEV-4 Low: advisory, scheduled maintenance, or a single missed sensor "
                    "reading with a working backup.",
                ),
            ),
            _h1(
                "3. SLA and notification timelines",
                _bullets(
                    "SEV-1: page the on-call operator and duty manager immediately; "
                    "acknowledge within 5 minutes; first internal situation note within "
                    "10 minutes; external notification within 15 minutes after manager "
                    "sign-off.",
                    "SEV-2: notify the on-call operator and duty manager within 10 "
                    "minutes; first internal note within 15 minutes; external notification "
                    "within 30 minutes after manager sign-off.",
                    "SEV-3: notify the on-call operator in the operations channel within "
                    "30 minutes; update the shift log within 60 minutes.",
                    "SEV-4: log the event and include it in the next shift handover.",
                ),
                "Timeline clocks start when the alert is first recorded by the monitoring "
                "system, not when someone opens the dashboard. Record every timestamp in "
                "UTC alongside local time.",
            ),
            _h1(
                "4. Manager sign-off versus auto-notify",
                "Automation exists to save time, not to bypass accountability. The "
                "following rules decide whether an alert can be sent automatically.",
                _h2(
                    "4.1 Auto-notify allowed",
                    _bullets(
                        "Internal on-call paging and operations-channel posts for SEV-3 "
                        "and SEV-4 events may send automatically.",
                        "Internal SEV-2 paging may send automatically, but any external "
                        "webhook or customer message still waits for manager sign-off.",
                        "Reminder messages about an already approved incident may send "
                        "automatically if the incident has not changed severity.",
                    )
                ),
                _h2(
                    "4.2 Manager sign-off required",
                    _bullets(
                        "Every external webhook, customer alert, or port-authority notice "
                        "for SEV-1 and SEV-2 requires duty manager approval before "
                        "dispatch.",
                        "Any alert that recommends closing a berth, rerouting a fleet, "
                        "derating a plant, or calling emergency services requires manager "
                        "sign-off, regardless of severity.",
                        "Any message whose draft was edited by the agent or that cites a "
                        "SOP retrieved from an unverified upload needs manager review.",
                        "Never let an automated workflow dial emergency services or send "
                        "a regulatory report without a named human approver.",
                    )
                ),
                _h2(
                    "4.3 Rejected or edited drafts",
                    "If a manager rejects a draft, record the reason code and keep the "
                    "original draft for review. If a manager edits a draft, the edited "
                    "version is the only version that may be sent. Webhook retries use "
                    "the same idempotency key so a network timeout cannot create a "
                    "duplicate alert.",
                ),
            ),
            _h1(
                "5. Escalation contacts and review",
                "If the primary contact does not acknowledge within the SLA, escalate to "
                "the backup contact and note the missed acknowledgement in the incident "
                "record.",
                _bullets(
                    "Duty Manager on call (synthetic demo): +91-22-5550-0401.",
                    "Backup Duty Manager (synthetic demo): +91-22-5550-0402.",
                    "Safety and Compliance Lead (synthetic demo): +91-22-5550-0403.",
                    "Platform On-call Engineer (synthetic demo): +91-22-5550-0404.",
                ),
                "After every SEV-1 or SEV-2 incident, review the timeline, notification "
                "delays, and any edited or rejected drafts within five working days. "
                "Export the review notes to the evaluation folder when the same retrieval "
                "or severity mistake keeps repeating.",
            ),
        ],
    }


DOCUMENTS = (port_high_wind, fleet_flood_rerouting, solar_heat_dust, incident_comms)


def main() -> int:
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    for builder in DOCUMENTS:
        spec = builder()
        path = build_pdf(
            OUTPUT_DIR / spec["filename"],
            title=spec["title"],
            code=spec["code"],
            revision=spec["revision"],
            sections=spec["sections"],
        )
        print(f"wrote {path.relative_to(OUTPUT_DIR.parent.parent)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
