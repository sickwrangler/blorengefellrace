(function () {
  "use strict";

  const mapElement = document.getElementById("route-map-interactive");
  const statusElement = document.getElementById("route-map-status");
  if (!mapElement || !statusElement) return;

  const showStatus = (message, isError = false) => {
    statusElement.textContent = message;
    statusElement.classList.toggle("route-map-status--error", isError);
  };

  if (!window.L) {
    showStatus("The interactive map could not load. The route description and GPX download remain available below.", true);
    return;
  }

  const map = window.L.map(mapElement, {
    keyboard: true,
    scrollWheelZoom: false,
    zoomControl: true,
  });
  const tiles = window.L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>',
    detectRetina: false,
    keepBuffer: 1,
    noWrap: true,
    referrerPolicy: "strict-origin-when-cross-origin",
    updateWhenIdle: true,
  });
  let tileFailures = 0;
  tiles.on("tileerror", () => {
    tileFailures += 1;
    if (tileFailures === 1) {
      showStatus("Some background map tiles are unavailable. The checkpoints, route description and GPX download remain available.", true);
    }
  });
  tiles.addTo(map);

  const start = [51.81323, -3.03694];
  const checkpoints = [
    { label: "CP1 · Summit trig", coordinates: [51.80049, -3.06025], grid: "SO 26985 11848", elevation: "558 m" },
    { label: "CP2 · Tram road", coordinates: [51.80536, -3.03984], grid: "SO 28400 12369", elevation: "300 m" },
  ];
  const bounds = window.L.latLngBounds([start, ...checkpoints.map(({ coordinates }) => coordinates)]);
  window.L.circleMarker(start, {
    color: "#173126", fillColor: "#fffdf8", fillOpacity: 1, radius: 7, weight: 3,
  }).addTo(map)
    .bindPopup("Start and finish: bottom of Church Lane, Llanfoist")
    .bindTooltip("Start / finish", { direction: "top", permanent: true, offset: [0, -8] });
  for (const { label, coordinates, grid, elevation } of checkpoints) {
    window.L.circleMarker(coordinates, {
      color: "#173126", fillColor: "#fffdf8", fillOpacity: 1, radius: 9, weight: 4,
    }).addTo(map)
      .bindTooltip(label, { direction: "top", permanent: true, offset: [0, -9] })
      .bindPopup(label + " · " + grid + " · " + elevation);
  }
  map.fitBounds(bounds, { padding: [30, 38] });

  fetch("downloads/blorenge-fell-race-2026.gpx")
    .then((response) => {
      if (!response.ok) throw new Error(`GPX request returned ${response.status}`);
      return response.text();
    })
    .then((text) => {
      const documentXml = new DOMParser().parseFromString(text, "application/xml");
      if (documentXml.querySelector("parsererror")) throw new Error("GPX could not be parsed");
      const points = [...documentXml.querySelectorAll("trkpt")].map((point) => [
        Number(point.getAttribute("lat")),
        Number(point.getAttribute("lon")),
      ]);
      if (points.length < 2 || points.some(([lat, lon]) => !Number.isFinite(lat) || !Number.isFinite(lon))) {
        throw new Error("GPX does not contain a usable track");
      }

      const route = window.L.polyline(points, {
        color: "#9a3f2b",
        opacity: 1,
        weight: 4,
        dashArray: "8 6",
      }).addTo(map);
      route.bindTooltip("Suggested route based on the 2026 GPX");
      route.bringToBack();

      const bearing = ([lat1, lon1], [lat2, lon2]) => {
        const radians = (degrees) => degrees * Math.PI / 180;
        const y = Math.sin(radians(lon2 - lon1)) * Math.cos(radians(lat2));
        const x = Math.cos(radians(lat1)) * Math.sin(radians(lat2))
          - Math.sin(radians(lat1)) * Math.cos(radians(lat2)) * Math.cos(radians(lon2 - lon1));
        return Math.atan2(y, x) * 180 / Math.PI;
      };
      [0.14, 0.3, 0.46, 0.62, 0.78, 0.9].forEach((fraction) => {
        const index = Math.min(points.length - 2, Math.max(1, Math.round((points.length - 1) * fraction)));
        const angle = bearing(points[index - 1], points[index + 1]);
        const icon = window.L.divIcon({
          className: "route-direction-icon",
          html: `<span aria-hidden="true" style="transform:rotate(${angle - 90}deg)">→</span>`,
          iconAnchor: [12, 12],
          iconSize: [24, 24],
        });
        window.L.marker(points[index], { icon, interactive: false, keyboard: false }).addTo(map);
      });
      map.fitBounds(bounds.extend(route.getBounds()), { padding: [30, 38] });
      if (tileFailures === 0) showStatus("Interactive route map loaded. Use the map controls to pan and zoom.");
    })
    .catch(() => {
      map.fitBounds(bounds, { padding: [30, 38] });
      showStatus("The suggested route line could not load. Checkpoints, route description and GPX download remain available.", true);
    });
}());
