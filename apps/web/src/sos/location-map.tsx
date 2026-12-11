/**
 * SOS location map (loaded on demand, so Leaflet stays out of the main bundle). In edit mode the
 * reporter taps the map or drags the pin; the accuracy ring is drawn only for a device position,
 * never for a hand-placed pin. Pins are CSS div icons, so the strict CSP holds.
 */
import { useEffect } from 'react';
import L from 'leaflet';
import { Circle, MapContainer, Marker, TileLayer, useMap, useMapEvents } from 'react-leaflet';
import 'leaflet/dist/leaflet.css';

const TILES = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
const ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
/** Bangladesh, when there is no point yet. */
const COUNTRY: [number, number] = [23.7, 90.35];

const PIN = L.divIcon({
  className: 'sos-pin',
  html: '<span class="sos-pin-pulse"></span><span class="sos-pin-dot"></span>',
  iconSize: [34, 34],
  iconAnchor: [17, 17],
});
const DEVICE = L.divIcon({ className: 'sos-pin sos-pin-device', html: '<span class="sos-pin-dot"></span>', iconSize: [18, 18], iconAnchor: [9, 9] });

export interface MapPoint {
  lat: number;
  lng: number;
}

export interface LocationMapProps {
  point: MapPoint | null;
  /** Metres; drawn only when the point is a device position. */
  accuracyM?: number | null;
  /** A second, fainter marker: the device's own reading when the reporter moved the pin. */
  device?: (MapPoint & { accuracyM?: number | null }) | null;
  editable?: boolean;
  onPick?: (p: MapPoint) => void;
  label: string;
}

export default function LocationMap({ point, accuracyM, device, editable = false, onPick, label }: LocationMapProps) {
  return (
    <div className="sos-map" role="region" aria-label={label}>
      <MapContainer center={point ? [point.lat, point.lng] : COUNTRY} zoom={point ? 16 : 7} scrollWheelZoom={false} className="sos-map-canvas">
        <TileLayer url={TILES} attribution={ATTRIBUTION} maxZoom={19} />
        <Follow point={point} />
        {editable && onPick && <Picker onPick={onPick} />}
        {device && (
          <>
            <Marker position={[device.lat, device.lng]} icon={DEVICE} interactive={false} />
            {device.accuracyM ? <Circle center={[device.lat, device.lng]} radius={device.accuracyM} pathOptions={{ className: 'sos-accuracy sos-accuracy-device' }} /> : null}
          </>
        )}
        {point && (
          <>
            {accuracyM ? <Circle center={[point.lat, point.lng]} radius={accuracyM} pathOptions={{ className: 'sos-accuracy' }} /> : null}
            <Marker
              position={[point.lat, point.lng]}
              icon={PIN}
              draggable={editable}
              keyboard={editable}
              eventHandlers={
                editable && onPick
                  ? {
                      dragend: (e) => {
                        const ll = (e.target as L.Marker).getLatLng();
                        onPick({ lat: ll.lat, lng: ll.lng });
                      },
                    }
                  : undefined
              }
            />
          </>
        )}
      </MapContainer>
    </div>
  );
}

function Picker({ onPick }: { onPick: (p: MapPoint) => void }) {
  useMapEvents({ click: (e) => onPick({ lat: e.latlng.lat, lng: e.latlng.lng }) });
  return null;
}

/** Keeps the point in view when it changes, and re-measures when the container resizes. */
function Follow({ point }: { point: MapPoint | null }) {
  const map = useMap();
  const lat = point?.lat;
  const lng = point?.lng;
  useEffect(() => {
    if (lat === undefined || lng === undefined) return;
    if (!map.getBounds().contains([lat, lng])) map.setView([lat, lng], Math.max(map.getZoom(), 15));
  }, [map, lat, lng]);
  useEffect(() => {
    const el = map.getContainer();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => map.invalidateSize());
    ro.observe(el);
    return () => ro.disconnect();
  }, [map]);
  return null;
}
