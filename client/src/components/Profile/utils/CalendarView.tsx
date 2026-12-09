import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { Dayjs } from "dayjs";
import { Button, Calendar, Card, Empty, Modal, Tag, Typography, message } from "antd";
import {
  CalendarOutlined,
  ClockCircleOutlined,
  EnvironmentOutlined,
  LeftOutlined,
  RightOutlined,
  TeamOutlined,
} from "@ant-design/icons";
import dayjs from "../../../utils/dayjs";
import { parseClassScheduleTime } from "../../../utils/classScheduleTime";
import { VIEWPORT_MEDIA_QUERIES } from "../../../constants/breakpoints";
import boy from "../../../images/profile/boys/boy0.png";
import girl from "../../../images/profile/girls/girl0.png";
import "./CalendarView.css";

const { Text, Title } = Typography;

const asLocalTime = parseClassScheduleTime;

const isMaleGender = (gender?: string) =>
  ["m", "male", "boy"].includes(String(gender || "").trim().toLowerCase());

type CalendarItem = {
  booking_id?: string | number;
  occurrence_id?: string | number;
  occurrence_number?: number;
  classes_total?: number;
  child_gender?: string;
  child_name?: string;
  listing_title?: string;
  partner_name?: string;
  outlet_address?: string;
  status?: string;
  booking_status?: string;
  rescheduled_to?: string;
  scheduled_date?: string;
  scheduled_end_date?: string;
  start_date?: string;
  end_date?: string;
  policy_snapshot?: string | MakeupPolicy | null;
};

type MakeupPolicy = {
  makeup_allowed?: boolean;
  makeup_notice_hours?: number | string;
};

type MakeupRequest = {
  occurrence_id: string | number;
  status: string;
};

type CalendarViewProps = {
  bookings?: CalendarItem[];
  occurrences?: CalendarItem[];
  makeupRequests?: MakeupRequest[];
  onRequestMakeup?: (item: CalendarItem) => void;
  onAddToEmail?: (item: CalendarItem) => void;
};

type CalendarCellInfo = {
  type: string;
  originNode: ReactNode;
};

const ChildAvatar = ({
  item,
  compact = false,
}: {
  item: CalendarItem;
  compact?: boolean;
}) => {
  const label = item.child_name || "Child";
  const image = isMaleGender(item.child_gender) ? boy : girl;
  return (
    <img
      className={`jp-child-avatar ${compact ? "is-compact" : ""}`}
      src={image}
      alt={label}
      title={`${label}: ${item.listing_title || "Class"}`}
    />
  );
};

const getStart = (item: CalendarItem) =>
  item.rescheduled_to || item.scheduled_date || item.start_date;

const getEnd = (item: CalendarItem) => {
  const originalStart = item.scheduled_date || item.start_date;
  const originalEnd = item.scheduled_end_date || item.end_date;

  if (!item.rescheduled_to || !originalStart || !originalEnd) return originalEnd;

  const duration = asLocalTime(originalEnd).diff(
    asLocalTime(originalStart),
    "minute",
  );
  return asLocalTime(item.rescheduled_to).add(duration, "minute");
};

const isCancelled = (item: CalendarItem) =>
  ["cancelled", "canceled"].includes(
    String(item.status || item.booking_status || "").trim().toLowerCase(),
  );

const getStatus = (item: CalendarItem) => {
  if (isCancelled(item)) return "cancelled";
  if (item.rescheduled_to || item.status === "rescheduled") return "rescheduled";
  if (asLocalTime(getEnd(item) || getStart(item)).isBefore(dayjs())) return "past";
  return "upcoming";
};

const getMakeupPolicy = (item: CalendarItem): MakeupPolicy => {
  let policy = item?.policy_snapshot;
  if (typeof policy === "string") {
    try {
      policy = JSON.parse(policy) as MakeupPolicy;
    } catch {
      policy = null;
    }
  }
  return policy ?? {};
};

const isCompactCalendarViewport = () =>
  [
    VIEWPORT_MEDIA_QUERIES.mobile,
    VIEWPORT_MEDIA_QUERIES.tabletPortrait,
  ].some((query) => window.matchMedia(query).matches);

const CalendarView = ({
  bookings = [],
  occurrences = [],
  makeupRequests = [],
  onRequestMakeup,
  onAddToEmail,
}: CalendarViewProps) => {
  const [selectedDate, setSelectedDate] = useState(dayjs());
  const [calendarValue, setCalendarValue] = useState(dayjs());
  const [nextClassIndex, setNextClassIndex] = useState(0);
  const [isMobileAgendaOpen, setIsMobileAgendaOpen] = useState(false);
  const [isMobile, setIsMobile] = useState(isCompactCalendarViewport);

  useEffect(() => {
    const mediaQueries = [
      window.matchMedia(VIEWPORT_MEDIA_QUERIES.mobile),
      window.matchMedia(VIEWPORT_MEDIA_QUERIES.tabletPortrait),
    ];
    const updateLayout = () => {
      const isCompact = mediaQueries.some((query) => query.matches);
      setIsMobile(isCompact);
      if (!isCompact) setIsMobileAgendaOpen(false);
    };

    mediaQueries.forEach((query) => query.addEventListener("change", updateLayout));
    return () =>
      mediaQueries.forEach((query) =>
        query.removeEventListener("change", updateLayout),
      );
  }, []);

  // Calendar is a forward-looking schedule, not booking history. Cancelled
  // occurrences remain available in the bookings list but are never calendar events.
  const displayData = (occurrences.length > 0 ? occurrences : bookings).filter(
    (item) => !isCancelled(item),
  );
  const makeupByOccurrence = useMemo(() => {
    const activeRequests = new Map<string | number, MakeupRequest>();
    makeupRequests.forEach((request) => {
      if (
        ["pending", "offered", "confirmed"].includes(request.status) &&
        !activeRequests.has(request.occurrence_id)
      ) {
        activeRequests.set(request.occurrence_id, request);
      }
    });
    return activeRequests;
  }, [makeupRequests]);

  const renderEventActions = (
    item: CalendarItem,
    status: string,
    mobile = false,
  ) => {
    if (status === "past" || status === "cancelled") return null;
    const request =
      item.occurrence_id === undefined
        ? undefined
        : makeupByOccurrence.get(item.occurrence_id);
    const policy = getMakeupPolicy(item);
    const requestDeadline = asLocalTime(getStart(item)).subtract(
      Number(policy.makeup_notice_hours || 0),
      "hour",
    );
    const canRequestMakeup =
      policy.makeup_allowed && dayjs().isBefore(requestDeadline);
    return (
      <div className="jp-agenda-actions">
        {request ? (
          <Tag className={`jp-makeup-tag is-${request.status}`}>
            Make-up {request.status}
          </Tag>
        ) : canRequestMakeup && item.occurrence_id ? (
          <Button onClick={() => onRequestMakeup?.(item)}>Request make-up</Button>
        ) : null}
        <Button
          type={mobile ? "primary" : "default"}
          icon={<CalendarOutlined />}
          onClick={() => addToCalendar(item)}
        >
          {mobile ? "Add to calendar" : "Add"}
        </Button>
      </div>
    );
  };

  const eventsByDate = useMemo(() => {
    const grouped: Record<string, CalendarItem[]> = {};

    displayData.forEach((item) => {
      const start = getStart(item);
      if (!start || !asLocalTime(start).isValid()) return;

      const key = asLocalTime(start).format("YYYY-MM-DD");
      if (!grouped[key]) grouped[key] = [];
      grouped[key].push(item);
    });

    Object.values(grouped).forEach((events) =>
      events.sort(
        (a, b) =>
          asLocalTime(getStart(a)).valueOf() -
          asLocalTime(getStart(b)).valueOf(),
      ),
    );

    return grouped;
  }, [displayData]);

  const selectedEvents = useMemo(
    () => eventsByDate[selectedDate.format("YYYY-MM-DD")] || [],
    [eventsByDate, selectedDate],
  );

  const upcomingEvents = useMemo(
    () =>
      displayData
        .filter(
          (item) =>
            getStatus(item) !== "cancelled" &&
            asLocalTime(getEnd(item) || getStart(item)).isAfter(dayjs()),
        )
        .sort(
          (a, b) =>
            asLocalTime(getStart(a)).valueOf() -
            asLocalTime(getStart(b)).valueOf(),
        ),
    [displayData],
  );

  const selectToday = () => {
    const today = dayjs();
    setSelectedDate(today);
    setCalendarValue(today);
  };

  const selectNextClass = () => {
    if (!upcomingEvents.length) return;

    const eventIndex = nextClassIndex % upcomingEvents.length;
    const date = asLocalTime(getStart(upcomingEvents[eventIndex]));
    setSelectedDate(date);
    setCalendarValue(date);
    setNextClassIndex((eventIndex + 1) % upcomingEvents.length);
  };

  const weekDays = useMemo(() => {
    const daysSinceMonday = (selectedDate.day() + 6) % 7;
    const weekStart = selectedDate.subtract(daysSinceMonday, "day");
    return Array.from({ length: 7 }, (_, index) => weekStart.add(index, "day"));
  }, [selectedDate]);

  const changeWeek = (amount: number) => {
    const nextDate = selectedDate.add(amount, "week");
    setSelectedDate(nextDate);
    setCalendarValue(nextDate);
  };

  const cellRender = (current: Dayjs, info: CalendarCellInfo) => {
    if (info.type !== "date") return info.originNode;

    const events = eventsByDate[current.format("YYYY-MM-DD")] || [];
    if (!events.length) return null;

    return (
      <div className="jp-calendar-children">
        {events.slice(0, 4).map((item) => {
          const status = getStatus(item);
          return (
            <span
              key={item.occurrence_id || item.booking_id}
              className={`jp-calendar-child is-${status}`}
            >
              <ChildAvatar item={item} />
            </span>
          );
        })}
        {events.length > 4 && (
          <span className="jp-calendar-more">+{events.length - 4}</span>
        )}
      </div>
    );
  };

  const addToCalendar = (item: CalendarItem) => {
    const start = asLocalTime(getStart(item));
    const end = asLocalTime(getEnd(item));
    const escapeICal = (value = "") =>
      String(value)
        .replace(/\\/g, "\\\\")
        .replace(/\n/g, "\\n")
        .replace(/,/g, "\\,")
        .replace(/;/g, "\\;");
    const formatDate = (date: Dayjs) => date.format("YYYYMMDDTHHmmss");
    const title = item.listing_title || "JuniorPass class";
    const description = `Class: ${title}\nPartner: ${item.partner_name || "N/A"}\nChild: ${item.child_name || "N/A"}`;
    const content = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//JuniorPass//EN",
      "CALSCALE:GREGORIAN",
      "BEGIN:VEVENT",
      `DTSTART:${formatDate(start)}`,
      `DTEND:${formatDate(end)}`,
      `DTSTAMP:${formatDate(dayjs())}`,
      `UID:${item.occurrence_id || item.booking_id}@juniorpass.com`,
      `DESCRIPTION:${escapeICal(description)}`,
      `LOCATION:${escapeICal(item.outlet_address || "TBD")}`,
      `SUMMARY:${escapeICal(title)}`,
      "STATUS:CONFIRMED",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const blob = new Blob([content], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = `${title.replace(/[^a-z0-9]+/gi, "_")}.ics`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);

    onAddToEmail?.(item);
    message.success("Calendar event downloaded");
  };

  return (
    <div className={`jp-calendar-layout ${isMobile ? "is-mobile" : "is-desktop"}`}>
      {isMobile && (
      <Card className="jp-mobile-week-card" bordered={false}>
        <div className="jp-mobile-week-header">
          <Button
            type="text"
            icon={<LeftOutlined />}
            aria-label="Previous week"
            onClick={() => changeWeek(-1)}
          />
          <div>
            <Text strong>{selectedDate.format("MMMM YYYY")}</Text>
            <button type="button" onClick={selectToday}>Go to today</button>
          </div>
          <Button
            type="text"
            icon={<RightOutlined />}
            aria-label="Next week"
            onClick={() => changeWeek(1)}
          />
        </div>

        <div className="jp-mobile-week-strip">
          {weekDays.map((date) => {
            const events = eventsByDate[date.format("YYYY-MM-DD")] || [];
            const active = date.isSame(selectedDate, "day");
            const today = date.isSame(dayjs(), "day");
            return (
              <button
                type="button"
                key={date.format("YYYY-MM-DD")}
                className={`${active ? "is-active" : ""} ${today ? "is-today" : ""}`}
                onClick={() => {
                  setSelectedDate(date);
                  setCalendarValue(date);
                  if (events.length) setIsMobileAgendaOpen(true);
                }}
                aria-label={date.format("dddd, D MMMM")}
              >
                <span className="jp-mobile-weekday">
                  {date.format("dd").slice(0, 1)}
                </span>
                <strong>{date.format("D")}</strong>
                <span className="jp-mobile-child-icons">
                  {events.slice(0, 2).map((event) => (
                    <ChildAvatar
                      key={event.occurrence_id || event.booking_id}
                      item={event}
                      compact
                    />
                  ))}
                  {events.length > 2 && <small>+{events.length - 2}</small>}
                </span>
              </button>
            );
          })}
        </div>

        {upcomingEvents.length > 0 && (
          <Button block onClick={selectNextClass} className="jp-mobile-next-class">
            Jump to next class <RightOutlined />
          </Button>
        )}
      </Card>
      )}

      {!isMobile && (
      <Card className="jp-calendar-card" bordered={false}>
        <div className="jp-calendar-intro">
          <div>
            <Title level={4}>Class calendar</Title>
            <Text type="secondary">Select a date to see its full schedule.</Text>
          </div>
          <div className="jp-calendar-actions">
            <Button onClick={selectToday}>Today</Button>
            <Button
              type="primary"
              disabled={!upcomingEvents.length}
              onClick={selectNextClass}
            >
              Next class <RightOutlined />
            </Button>
          </div>
        </div>

        <div className="jp-calendar-legend" aria-label="Calendar status legend">
          <span><i className="is-upcoming" /> Upcoming</span>
          <span><i className="is-rescheduled" /> Rescheduled</span>
        </div>

        <Calendar
          value={calendarValue}
          fullscreen
          cellRender={cellRender}
          onSelect={(date, info) => {
            setCalendarValue(date);
            if (!info || info.source === "date") setSelectedDate(date);
          }}
          onPanelChange={(date) => setCalendarValue(date)}
          className="jp-calendar"
        />
      </Card>
      )}

      {!isMobile && (
      <Card className="jp-agenda-card" bordered={false}>
        <div className="jp-agenda-header">
          <div>
            <Text type="secondary">Selected day</Text>
            <Title level={4}>{selectedDate.format("dddd, D MMMM")}</Title>
          </div>
          <Tag>{selectedEvents.length} {selectedEvents.length === 1 ? "class" : "classes"}</Tag>
        </div>

        {!selectedEvents.length ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="No classes scheduled for this day"
          />
        ) : (
          <div className="jp-agenda-list">
            {selectedEvents.map((item) => {
              const start = getStart(item);
              const end = getEnd(item);
              const status = getStatus(item);
              return (
                <article
                  key={item.occurrence_id || item.booking_id}
                  className={`jp-agenda-item is-${status}`}
                >
                  <div className="jp-agenda-time">
                    <strong>{asLocalTime(start).format("HH:mm")}</strong>
                    <span>{asLocalTime(end).format("HH:mm")}</span>
                  </div>
                  <div className="jp-agenda-details">
                    <div className="jp-agenda-title-row">
                      <Text strong>{item.listing_title}</Text>
                      {status === "cancelled" && <Tag color="red">Cancelled</Tag>}
                      {status === "rescheduled" && <Tag color="orange">Rescheduled</Tag>}
                      {item.occurrence_number && (
                        <Tag>Class {item.occurrence_number}/{item.classes_total}</Tag>
                      )}
                    </div>
                    <Text type="secondary"><TeamOutlined /> {item.child_name || "Child"}</Text>
                    <Text type="secondary"><ClockCircleOutlined /> {item.partner_name || "Partner unavailable"}</Text>
                    {item.outlet_address && (
                      <Text type="secondary"><EnvironmentOutlined /> {item.outlet_address}</Text>
                    )}
                  </div>
                  {renderEventActions(item, status)}
                </article>
              );
            })}
          </div>
        )}
      </Card>
      )}

      {isMobile && (
      <Modal
        open={isMobileAgendaOpen}
        onCancel={() => setIsMobileAgendaOpen(false)}
        footer={null}
        title={selectedDate.format("dddd, D MMMM")}
        className="jp-mobile-agenda-modal"
      >
        <div className="jp-mobile-dialog-summary">
          <Tag>
            {selectedEvents.length} {selectedEvents.length === 1 ? "class" : "classes"}
          </Tag>
        </div>
        <div className="jp-agenda-list">
          {selectedEvents.map((item) => {
            const start = getStart(item);
            const end = getEnd(item);
            const status = getStatus(item);
            return (
              <article
                key={item.occurrence_id || item.booking_id}
                className={`jp-agenda-item is-${status}`}
              >
                <div className="jp-agenda-time">
                  <strong>{asLocalTime(start).format("HH:mm")}</strong>
                  <span>{asLocalTime(end).format("HH:mm")}</span>
                </div>
                <div className="jp-agenda-details">
                  <div className="jp-mobile-child-heading">
                    <ChildAvatar item={item} />
                    <div>
                      <Text strong>{item.listing_title}</Text>
                      <Text type="secondary">{item.child_name || "Child"}</Text>
                    </div>
                  </div>
                  <div className="jp-agenda-title-row">
                    {status === "cancelled" && <Tag color="red">Cancelled</Tag>}
                    {status === "rescheduled" && <Tag color="orange">Rescheduled</Tag>}
                    {item.occurrence_number && (
                      <Tag>Class {item.occurrence_number}/{item.classes_total}</Tag>
                    )}
                  </div>
                  <Text type="secondary">
                    <ClockCircleOutlined /> {item.partner_name || "Partner unavailable"}
                  </Text>
                  {item.outlet_address && (
                    <Text type="secondary">
                      <EnvironmentOutlined /> {item.outlet_address}
                    </Text>
                  )}
                </div>
                {renderEventActions(item, status, true)}
              </article>
            );
          })}
        </div>
      </Modal>
      )}
    </div>
  );
};

export default CalendarView;
