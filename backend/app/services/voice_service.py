import json
import httpx

from app.config import settings
from app.schemas import BusTelemetryOut, VoiceLanguage, VoiceQueryResponse
from app.services.live_poller import live_poller


def _local_match_bus(
    query: str, buses: list[BusTelemetryOut]
) -> BusTelemetryOut | None:
    if not buses:
        return None
    q = query.lower().strip()

    all_active = live_poller.get_active_buses()
    search_pool = list(buses) + [b for b in all_active if b not in buses]

    for bus in search_pool:
        if (
            bus.routeNumber.lower() in q
            or bus.destination.lower() in q
            or bus.origin.lower() in q
            or any(s.name.lower() in q for s in bus.stops)
        ):
            return bus

    keyword_routes = [
        (("karimnagar", "kphb", "jntu", "kukatpally", "కరీంనగర్", "करीमनगर"), "5A"),
        (("gachibowli", "hitech", "madhapur", "secunderabad", "గచ్చిబౌలి", "गचीबोवली"), "218"),
        (("charminar", "mehdipatnam", "nampally", "చార్మినార్", "चारमीनार"), "45"),
        (("kondapur", "jubilee", "కొండాపూర్", "कोंडापुर"), "10H"),
    ]
    for keywords, target_route in keyword_routes:
        if any(kw in q for kw in keywords):
            for bus in search_pool:
                if bus.routeNumber.upper() == target_route:
                    return bus
            fallback_bus = live_poller.get_bus(target_route)
            if fallback_bus:
                return fallback_bus

    return buses[0]


def _format_reply(
    bus: BusTelemetryOut | None, language: VoiceLanguage
) -> str:
    if not bus:
        if language == "TE":
            return "క్షమించండి, ప్రస్తుతం సమీపంలో లైవ్ బస్సులు అందుబాటులో లేవు."
        if language == "HI":
            return "क्षमा करें, अभी आसपास कोई लाइव बस उपलब्ध नहीं है।"
        return "Sorry, no live buses matched your route right now."

    if language == "TE":
        return (
            f"తదుపరి బస్సు ({bus.routeNumber}) {bus.etaMinutes} నిమిషాల్లో వస్తుంది. "
            f"ఇది {bus.distanceKm} కి.మీ దూరంలో ఉంది (తదుపరి స్టాప్: {bus.nextStop})."
        )
    if language == "HI":
        return (
            f"अगली बस ({bus.routeNumber}) {bus.etaMinutes} मिनट में पहुंचेगी। "
            f"यह {bus.distanceKm} किमी दूर है (अगला स्टॉप: {bus.nextStop})।"
        )
    return (
        f"The next bus ({bus.routeNumber}) arrives in {bus.etaMinutes} mins. "
        f"It's {bus.distanceKm} km away."
    )


async def handle_voice_query(
    query: str,
    language: VoiceLanguage,
    buses: list[BusTelemetryOut],
) -> VoiceQueryResponse:
    """Parse transit intent using Gemini API if configured, with reliable local fallback."""
    matched = _local_match_bus(query, buses)

    if settings.gemini_api_key.strip():
        try:
            bus_summary = [
                {
                    "id": b.id,
                    "routeNumber": b.routeNumber,
                    "routeName": b.routeName,
                    "nextStop": b.nextStop,
                    "etaMinutes": b.etaMinutes,
                    "distanceKm": b.distanceKm,
                    "status": b.statusLabel,
                }
                for b in buses[:15]
            ]
            prompt = (
                "You are SmartBus AI, a concise Hyderabad TGSRTC transit assistant.\n"
                f"User language: {language} (EN=English, TE=Telugu, HI=Hindi).\n"
                f"User query: {query}\n"
                f"Live buses: {json.dumps(bus_summary)}\n"
                'Respond strictly as JSON: {"busId": "<matching id>", "intent": "next_bus_eta", "reply": "<1-2 concise sentences in the requested language>"}'
            )
            url = (
                "https://generativelanguage.googleapis.com/v1beta/models/"
                f"gemini-2.5-flash:generateContent?key={settings.gemini_api_key.strip()}"
            )
            async with httpx.AsyncClient(timeout=8.0) as client:
                resp = await client.post(
                    url,
                    json={
                        "contents": [{"parts": [{"text": prompt}]}],
                        "generationConfig": {"responseMimeType": "application/json"},
                    },
                )
            if resp.status_code == 200:
                data = resp.json()
                raw_text = data["candidates"][0]["content"]["parts"][0]["text"]
                parsed = json.loads(raw_text)
                chosen_id = str(parsed.get("busId") or "")
                chosen_bus = next(
                    (b for b in buses if b.id == chosen_id or b.routeNumber == chosen_id),
                    matched,
                )
                reply = str(parsed.get("reply") or "").strip() or _format_reply(
                    chosen_bus, language
                )
                return VoiceQueryResponse(
                    response=reply,
                    language=language,
                    intent=str(parsed.get("intent") or "next_bus_eta"),
                    matchedBus=chosen_bus,
                )
        except Exception:
            pass

    return VoiceQueryResponse(
        response=_format_reply(matched, language),
        language=language,
        intent="next_bus_eta",
        matchedBus=matched,
    )
