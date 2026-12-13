use super::history::{
    BrowserHistory, ClosedBrowser, ClosedBrowsers, HistoryEntry, filter_closed, filter_history,
    now_ms, relative_time, shorten_url,
};
use super::site_icon;
use gpui::prelude::FluentBuilder as _;
use gpui::*;
use gpui_base::input::{Input, InputEvent, InputState};
use serde_json::{Value, json};

pub const HISTORY_MOD: &str = "browser-history";

const VISIBLE_ROWS: usize = 10;
const ROW_H: f32 = 42.0;
const HEAD_H: f32 = 26.0;
const LIST_H: f32 = VISIBLE_ROWS as f32 * ROW_H;
const MAX_CLOSED_SHOWN: usize = 8;
const MAX_HISTORY_SHOWN: usize = 200;

#[derive(Clone)]
enum RowKind {
    Closed { index: usize },
    Visit(HistoryEntry),
}

#[derive(Clone)]
struct Row {
    section: &'static str,
    title: String,
    subtitle: String,
    url_for_icon: String,
    time: String,
    badge: Option<&'static str>,
    kind: RowKind,
}

pub struct HistoryView {
    overlay: String,
    profile: String,
    input: Entity<InputState>,
    query: String,
    selected: usize,
    scroll: f32,
    rows: Vec<Row>,
    has_agent_history: bool,
    _input: Subscription,
}

impl HistoryView {
    pub fn new(props: &Value, window: &mut Window, cx: &mut Context<Self>) -> Self {
        let overlay = props
            .get("overlay")
            .and_then(Value::as_str)
            .unwrap_or("history")
            .to_owned();
        let profile = match props.get("profile").and_then(Value::as_str) {
            Some("agent") => "agent".to_owned(),
            _ => "person".to_owned(),
        };
        let initial_query = props
            .get("query")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_owned();

        let input = cx.new(|cx| {
            InputState::new(window, cx)
                .placeholder("Search browsing history & recently closed tabs…")
        });
        if !initial_query.is_empty() {
            input.update(cx, |i, cx| i.set_value(initial_query.clone(), window, cx));
        }
        input.update(cx, |i, cx| {
            i.focus(window, cx);
            if !initial_query.is_empty() {
                i.select_all(window, cx);
            }
        });

        let sub = cx.subscribe_in(&input, window, |this, input, event, _window, cx| match event {
            InputEvent::Change => {
                let next = input.read(cx).value().to_string();
                if this.query != next {
                    this.query = next;
                    this.selected = 0;
                    this.scroll = 0.0;
                    this.rebuild_rows(false, cx);
                    cx.notify();
                }
            }
            InputEvent::PressEnter { shift, .. } => {
                this.open_selected(*shift, cx);
            }
            _ => {}
        });

        let mut view = Self {
            overlay,
            profile,
            input,
            query: initial_query,
            selected: 0,
            scroll: 0.0,
            rows: Vec::new(),
            has_agent_history: false,
            _input: sub,
        };
        view.rebuild_rows(true, cx);
        view
    }

    fn rebuild_rows(&mut self, force_refresh: bool, cx: &mut Context<Self>) {
        if !cx.has_global::<BrowserHistory>() {
            cx.set_global(BrowserHistory::default());
        }
        let (entries, has_agent) = cx.update_global::<BrowserHistory, _>(|history, _| {
            let entries = history.entries(&self.profile, force_refresh).to_vec();
            let has_agent = !history.entries("agent", force_refresh).is_empty();
            (entries, has_agent)
        });
        self.has_agent_history = has_agent;

        let closed_all = if cx.has_global::<ClosedBrowsers>() {
            cx.global::<ClosedBrowsers>().0.clone()
        } else {
            Vec::new()
        };
        let closed_for_profile: Vec<(usize, ClosedBrowser)> =
            filter_closed(&closed_all, &self.query, MAX_CLOSED_SHOWN)
                .into_iter()
                .filter(|(_, item)| item.profile == self.profile)
                .collect();

        let filtered_history = filter_history(&entries, &self.query, MAX_HISTORY_SHOWN);
        let now = now_ms();

        let mut rows = Vec::with_capacity(closed_for_profile.len() + filtered_history.len());
        for (i, (orig_idx, item)) in closed_for_profile.into_iter().enumerate() {
            let badge = if i == 0 && self.query.trim().is_empty() && self.profile == "person" {
                Some("⌘⇧T")
            } else {
                Some("Closed")
            };
            rows.push(Row {
                section: "Recently Closed",
                title: item.display_title(),
                subtitle: item.display_url(),
                url_for_icon: item.url.clone(),
                time: relative_time(item.closed_at_ms, now),
                badge,
                kind: RowKind::Closed { index: orig_idx },
            });
        }
        for entry in filtered_history {
            let title = if entry.title.trim().is_empty() {
                super::url_label(&entry.url)
            } else {
                entry.title.clone()
            };
            rows.push(Row {
                section: "History",
                title,
                subtitle: shorten_url(&entry.url),
                url_for_icon: entry.url.clone(),
                time: relative_time(entry.last_visit_ms, now),
                badge: None,
                kind: RowKind::Visit(entry),
            });
        }

        self.rows = rows;
        if self.rows.is_empty() {
            self.selected = 0;
            self.scroll = 0.0;
        } else {
            self.selected = self.selected.min(self.rows.len() - 1);
        }
    }

    fn close(&self) {
        crate::mods::request(crate::mods::Request::Run {
            name: "overlay.close".into(),
            args: json!({ "id": self.overlay }),
        });
    }

    fn open_row(&self, row: &Row, split: bool) {
        self.close();
        match &row.kind {
            RowKind::Closed { index } => {
                let mut args = json!({ "index": *index });
                if split {
                    args["place"] = json!("right");
                }
                crate::mods::request(crate::mods::Request::Run {
                    name: "browser.reopen".into(),
                    args,
                });
            }
            RowKind::Visit(entry) => {
                let mut args = json!({
                    "url": entry.url,
                    "profile": self.profile,
                    "focus": true,
                });
                if split {
                    args["place"] = json!("right");
                }
                crate::mods::request(crate::mods::Request::Run {
                    name: "browser.open".into(),
                    args,
                });
            }
        }
    }

    fn open_selected(&self, split: bool, _cx: &mut Context<Self>) {
        if let Some(row) = self.rows.get(self.selected) {
            self.open_row(row, split);
        }
    }

    fn switch_profile(&mut self, profile: &str, window: &mut Window, cx: &mut Context<Self>) {
        if self.profile == profile {
            return;
        }
        self.profile = profile.to_owned();
        self.selected = 0;
        self.scroll = 0.0;
        self.rebuild_rows(true, cx);
        self.input.update(cx, |i, cx| i.focus(window, cx));
        cx.notify();
    }

    fn layout_rows(&self) -> (Vec<(bool, f32, f32)>, f32) {
        let mut tops = Vec::with_capacity(self.rows.len());
        let mut y = 0.0f32;
        for (i, row) in self.rows.iter().enumerate() {
            let head = i == 0 || row.section != self.rows[i - 1].section;
            let title_y = y;
            let row_y = y + if head { HEAD_H } else { 0.0 };
            tops.push((head, title_y, row_y));
            y = row_y + ROW_H;
        }
        (tops, y)
    }

    fn ensure_selected_visible(&mut self, tops: &[(bool, f32, f32)], total: f32) {
        let max_scroll = (total - LIST_H).max(0.0);
        if let Some(&(head, title_y, row_y)) = tops.get(self.selected) {
            let from = if head { title_y } else { row_y };
            if from < self.scroll {
                self.scroll = from;
            }
            if row_y + ROW_H > self.scroll + LIST_H {
                self.scroll = row_y + ROW_H - LIST_H;
            }
        }
        self.scroll = self.scroll.clamp(0.0, max_scroll);
    }
}

fn render_site_icon(url: &str) -> AnyElement {
    let color = crate::settings::color;
    let icon = site_icon(url);
    if icon.tint {
        svg()
            .path(icon.path)
            .size(px(14.))
            .flex_none()
            .text_color(
                icon.color
                    .and_then(crate::settings::parse_hex)
                    .unwrap_or_else(|| color("muted")),
            )
            .into_any_element()
    } else {
        img(crate::mods::app_dir().join(icon.path))
            .w(px(14.))
            .h(px(14.))
            .flex_none()
            .into_any_element()
    }
}

impl Render for HistoryView {
    fn render(&mut self, _window: &mut Window, cx: &mut Context<Self>) -> impl IntoElement {
        let color = crate::settings::color;
        let (tops, total) = self.layout_rows();
        let fixed = total > LIST_H;
        self.ensure_selected_visible(&tops, total);
        let scroll = self.scroll;
        let max_scroll = (total - LIST_H).max(0.0);

        let mut list: Vec<AnyElement> = Vec::new();
        for (i, row) in self.rows.iter().enumerate() {
            let (head, title_y, row_y) = tops[i];
            if head && (!fixed || (row_y > scroll && title_y < scroll + LIST_H)) {
                let mut header = div()
                    .px(px(14.))
                    .pb(px(4.))
                    .flex()
                    .items_end()
                    .text_size(px(11.))
                    .font_weight(FontWeight::SEMIBOLD)
                    .text_color(color("dim"))
                    .child(row.section);
                header = if fixed {
                    header
                        .absolute()
                        .left_0()
                        .right_0()
                        .top(px(title_y - scroll))
                        .h(px(HEAD_H))
                } else {
                    header.flex_none().h(px(HEAD_H))
                };
                list.push(header.into_any_element());
            }
            if fixed && (row_y + ROW_H <= scroll || row_y >= scroll + LIST_H) {
                continue;
            }
            let selected = i == self.selected;
            let row_clone = row.clone();
            let mut item = div()
                .id(("history-row", i))
                .mx(px(6.))
                .px(px(10.))
                .flex()
                .items_center()
                .gap(px(10.))
                .rounded(px(7.))
                .cursor_pointer()
                .when(selected, |el| el.bg(color("selected")))
                .hover(|s| s.bg(color("hover")))
                .on_mouse_down(
                    MouseButton::Left,
                    cx.listener(move |this, ev: &MouseDownEvent, _, _| {
                        this.open_row(&row_clone, ev.modifiers.shift);
                    }),
                )
                .child(render_site_icon(&row.url_for_icon))
                .child(
                    div()
                        .flex_1()
                        .min_w_0()
                        .flex()
                        .flex_col()
                        .justify_center()
                        .child(
                            div()
                                .min_w_0()
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .text_ellipsis()
                                .text_size(px(12.8))
                                .text_color(if selected {
                                    color("foreground")
                                } else {
                                    color("foreground")
                                })
                                .child(row.title.clone()),
                        )
                        .child(
                            div()
                                .min_w_0()
                                .overflow_hidden()
                                .whitespace_nowrap()
                                .text_ellipsis()
                                .text_size(px(11.))
                                .text_color(color("dim"))
                                .child(row.subtitle.clone()),
                        ),
                )
                .when_some(row.badge, |el, badge| {
                    el.child(
                        div()
                            .flex_none()
                            .px(px(6.))
                            .py(px(1.))
                            .rounded(px(4.))
                            .border_1()
                            .border_color(color("border"))
                            .bg(color("raised"))
                            .text_size(px(10.5))
                            .text_color(color("muted"))
                            .child(badge),
                    )
                })
                .when(!row.time.is_empty(), |el| {
                    el.child(
                        div()
                            .flex_none()
                            .text_size(px(11.))
                            .text_color(color("dim"))
                            .child(row.time.clone()),
                    )
                });
            item = if fixed {
                item.absolute()
                    .left_0()
                    .right_0()
                    .top(px(row_y - scroll))
                    .h(px(ROW_H))
            } else {
                item.flex_none().h(px(ROW_H))
            };
            list.push(item.into_any_element());
        }

        let row_count = self.rows.len();
        let profile_tabs = self.has_agent_history.then(|| {
            let pill = |id: &'static str, label: &'static str, target: &'static str| {
                let active = self.profile == target;
                div()
                    .id(id)
                    .px(px(8.))
                    .py(px(2.))
                    .rounded(px(5.))
                    .cursor_pointer()
                    .text_size(px(11.))
                    .when(active, |el| {
                        el.bg(color("selected")).text_color(color("foreground"))
                    })
                    .when(!active, |el| {
                        el.text_color(color("dim")).hover(|s| s.bg(color("hover")))
                    })
                    .on_mouse_down(
                        MouseButton::Left,
                        cx.listener(move |this, _, window, cx| {
                            this.switch_profile(target, window, cx);
                        }),
                    )
                    .child(label)
            };
            div()
                .flex_none()
                .flex()
                .items_center()
                .gap(px(4.))
                .child(pill("history-profile-person", "Personal", "person"))
                .child(pill("history-profile-agent", "Agent", "agent"))
        });

        div()
            .id("browser-history-overlay")
            .w_full()
            .min_h_0()
            .flex()
            .flex_col()
            .p(px(16.))
            .gap(px(10.))
            .bg(color("popover"))
            .text_color(color("foreground"))
            .on_key_down(cx.listener(move |this, ev: &KeyDownEvent, _, cx| {
                let key = ev.keystroke.key.as_str();
                if key == "escape" {
                    this.close();
                    cx.stop_propagation();
                    return;
                }
                if this.rows.is_empty() {
                    return;
                }
                let last = this.rows.len() - 1;
                match key {
                    "down" => this.selected = (this.selected + 1).min(last),
                    "up" => this.selected = this.selected.saturating_sub(1),
                    "pagedown" => this.selected = (this.selected + VISIBLE_ROWS).min(last),
                    "pageup" => this.selected = this.selected.saturating_sub(VISIBLE_ROWS),
                    _ => return,
                }
                cx.stop_propagation();
                cx.notify();
            }))
            .child(
                div()
                    .h(px(36.))
                    .flex_none()
                    .px(px(10.))
                    .flex()
                    .items_center()
                    .gap(px(8.))
                    .rounded(px(9.))
                    .border_1()
                    .border_color(color("accent"))
                    .bg(color("background"))
                    .child(
                        div()
                            .flex_1()
                            .min_w_0()
                            .text_size(px(13.))
                            .child(Input::new(&self.input)),
                    )
                    .when_some(profile_tabs, |el, tabs| el.child(tabs))
                    .child(div().text_size(px(11.)).text_color(color("dim")).child("Esc")),
            )
            .child(if row_count > 0 {
                div()
                    .id("browser-history-rows")
                    .relative()
                    .when(fixed, |el| el.h(px(LIST_H)).overflow_hidden())
                    .on_scroll_wheel(cx.listener(move |this, ev: &ScrollWheelEvent, _, cx| {
                        let dy: f32 = ev.delta.pixel_delta(px(ROW_H)).y.into();
                        this.scroll = (this.scroll - dy).clamp(0.0, max_scroll);
                        while this.selected + 1 < tops.len() {
                            let (head, title_y, row_y) = tops[this.selected];
                            let from = if head { title_y } else { row_y };
                            if from < this.scroll {
                                this.selected += 1;
                            } else {
                                break;
                            }
                        }
                        while this.selected > 0 {
                            let (_, _, row_y) = tops[this.selected];
                            if row_y + ROW_H > this.scroll + LIST_H {
                                this.selected -= 1;
                            } else {
                                break;
                            }
                        }
                        cx.notify();
                    }))
                    .children(if fixed {
                        list
                    } else {
                        vec![div().flex().flex_col().children(list).into_any_element()]
                    })
                    .into_any_element()
            } else {
                div()
                    .px(px(14.))
                    .py(px(16.))
                    .text_size(px(13.))
                    .text_color(color("dim"))
                    .child(if self.query.trim().is_empty() {
                        "No browsing history yet.".to_owned()
                    } else {
                        format!("Nothing in history matches \"{}\".", self.query.trim())
                    })
                    .into_any_element()
            })
            .child(
                div()
                    .flex_none()
                    .px(px(6.))
                    .flex()
                    .items_center()
                    .justify_between()
                    .text_size(px(11.))
                    .text_color(color("dim"))
                    .child("Enter open tab · Shift+Enter split right · ↑↓ navigate")
                    .child("⌘⇧T reopen closed"),
            )
    }
}
