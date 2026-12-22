//! Chatroom handles: the short first name ("Milo") that a session gets when it first becomes a member of a room, by
//! which the user and other sessions address it. A handle is unique, ignoring case, and belongs to its session for
//! good: neither leaving or deleting the room nor deleting the session frees it.

use std::collections::{HashMap, HashSet};

use crate::util::random_bytes;

/// The names handles are picked from: common first names of several languages that are easy to say and to tell apart.
/// None is an ordinary word, a month, a well-known tool or model, or one of this project's own names. The tests hold
/// the rules for their form.
const NAMES: &[&str] = &[
    "Aaron", "Abel", "Adele", "Adrian", "Agata", "Ahmed", "Aiko", "Akira", "Alan", "Alba", "Aldo",
    "Alec", "Alfred", "Amara", "Amina", "Amos", "Anders", "Andrei", "Anika", "Anja", "Anton",
    "Arlo", "Armin", "Arnold", "Asher", "Astrid", "Ayla", "Aziz", "Bashir", "Bela", "Belen",
    "Benno", "Beth", "Betty", "Bianca", "Bjorn", "Bogdan", "Boris", "Bram", "Brenda", "Brian",
    "Brigit", "Bruce", "Callum", "Calvin", "Camila", "Carlos", "Carmen", "Cecil", "Cedric",
    "Cesar", "Chiara", "Chloe", "Chris", "Clara", "Clive", "Colin", "Conor", "Cosima", "Cyril",
    "Cyrus", "Dagmar", "Damian", "Dana", "Daniel", "Daphne", "Dario", "David", "Debora", "Delia",
    "Denis", "Derek", "Diego", "Dieter", "Dmitri", "Dorota", "Duncan", "Dustin", "Edgar", "Edith",
    "Edmund", "Edwin", "Egon", "Elena", "Elias", "Elio", "Elke", "Emil", "Emre", "Enid", "Enrico",
    "Enzo", "Erica", "Erik", "Ernst", "Esme", "Estela", "Esther", "Ethan", "Etta", "Eva", "Evelyn",
    "Ezra", "Fabian", "Fabio", "Faisal", "Farah", "Fatima", "Felipe", "Felix", "Femke", "Fergus",
    "Fiona", "Floris", "Floyd", "Franka", "Freddy", "Freya", "Fritz", "Gabor", "Galina", "Gareth",
    "Gavin", "George", "Gerald", "Gideon", "Gino", "Gisela", "Giulia", "Gleb", "Goran", "Gordon",
    "Graham", "Gregor", "Greta", "Gunnar", "Gustav", "Hakim", "Hamid", "Hamza", "Hannes", "Harold",
    "Haruki", "Hassan", "Heidi", "Helga", "Helmut", "Henrik", "Henry", "Herman", "Hilda", "Hiro",
    "Hubert", "Hugo", "Ian", "Igor", "Ilona", "Ilse", "Imani", "Imogen", "Imran", "Indira", "Ines",
    "Inga", "Ingrid", "Irena", "Irma", "Isaac", "Isabel", "Isla", "Ismael", "Ivar", "Ivo", "Izumi",
    "Jacob", "James", "Jamil", "Javier", "Jenna", "Jeremy", "Joel", "Jonas", "Jordi", "Jorge",
    "Josef", "Joshua", "Junko", "Kaito", "Kamal", "Karim", "Karl", "Kasia", "Katrin", "Keiko",
    "Keith", "Kenji", "Kevin", "Khalid", "Kiran", "Kofi", "Konrad", "Krista", "Kumar", "Kyle",
    "Kyra", "Laila", "Lars", "Laura", "Lazar", "Leif", "Leona", "Leslie", "Levi", "Lidia",
    "Lionel", "Lorna", "Lotte", "Louis", "Lucas", "Lucia", "Ludwig", "Luigi", "Magnus", "Maja",
    "Malik", "Manuel", "Marcel", "Marco", "Marek", "Marius", "Marlon", "Marta", "Martin", "Masha",
    "Matias", "Matteo", "Megan", "Mehmet", "Mia", "Miguel", "Mikael", "Milena", "Milo", "Minna",
    "Miriam", "Moira", "Nabil", "Nadia", "Nadine", "Naomi", "Nathan", "Neil", "Nelson", "Nico",
    "Nicole", "Niels", "Nigel", "Nikita", "Nina", "Noah", "Nora", "Noriko", "Oda", "Odette",
    "Olaf", "Oleg", "Omar", "Oona", "Oriana", "Orla", "Oscar", "Osman", "Otis", "Otto", "Owen",
    "Pablo", "Paloma", "Pamela", "Patrik", "Paul", "Pavel", "Pedro", "Perla", "Petra", "Philip",
    "Phoebe", "Pierre", "Pilar", "Pippa", "Quincy", "Rafael", "Ragnar", "Rahul", "Ralf", "Ramiro",
    "Ramon", "Raquel", "Rashid", "Rasmus", "Remy", "Renata", "Rene", "Reza", "Robert", "Rohan",
    "Roland", "Rosa", "Roxana", "Ruben", "Rudolf", "Rufus", "Rupert", "Ruth", "Sabine", "Salma",
    "Samir", "Samuel", "Sandra", "Sanjay", "Saskia", "Sean", "Serena", "Sergio", "Shane", "Shirin",
    "Silas", "Silvia", "Simon", "Sofia", "Stefan", "Stella", "Steven", "Sunil", "Sven", "Tadeo",
    "Takumi", "Talia", "Tariq", "Teodor", "Teresa", "Tessa", "Thea", "Thelma", "Thomas", "Tiago",
    "Tibor", "Timo", "Timur", "Tobias", "Tomoko", "Toni", "Trudy", "Udo", "Ulla", "Ulrich", "Uma",
    "Ursula", "Vasco", "Vera", "Vesna", "Vidar", "Vijay", "Vikram", "Viktor", "Vilma", "Virgil",
    "Vito", "Vivek", "Vivian", "Walter", "Wanda", "Werner", "Wesley", "Wilbur", "Willem", "Winnie",
    "Xander", "Xavi", "Xenia", "Ximena", "Yael", "Yannis", "Yasmin", "Yoshi", "Yuki", "Yusuf",
    "Yvette", "Yvonne", "Zadie", "Zahra", "Zelda", "Zenon", "Zoltan",
];

/// A new handle, as `relay_handles` stores it.
pub(super) struct HandleRow {
    pub(super) session_id: String,
    pub(super) handle: String,
    pub(super) assigned_at: i64,
}

/// Every handle assigned so far, also those of sessions that are in no room now.
#[derive(Debug, Default)]
pub(super) struct Handles {
    by_session: HashMap<String, String>,
    /// The session of each handle, by the handle in lower case.
    sessions: HashMap<String, String>,
}

impl Handles {
    pub(super) fn insert(&mut self, session: String, handle: String) {
        self.sessions
            .insert(handle.to_ascii_lowercase(), session.clone());
        self.by_session.insert(session, handle);
    }

    /// The handle of `session`, if it has one.
    pub(super) fn of(&self, session: &str) -> Option<&str> {
        self.by_session.get(session).map(String::as_str)
    }

    /// The session whose handle is `handle`, ignoring case.
    pub(super) fn session(&self, handle: &str) -> Option<&str> {
        self.sessions
            .get(&handle.to_ascii_lowercase())
            .map(String::as_str)
    }

    /// Picks a handle that is neither assigned nor in `avoid`, which is in lower case.
    pub(super) fn pick(&self, avoid: &HashSet<String>) -> String {
        pick(NAMES, |candidate| {
            self.sessions.contains_key(candidate) || avoid.contains(candidate)
        })
    }
}

/// A random one of `names` that is not `taken`, which gets it in lower case. When all are taken, one with the suffix
/// `-2`, then `-3`, and so on.
fn pick(names: &[&str], taken: impl Fn(&str) -> bool) -> String {
    let mut suffix = String::new();
    let mut next = 2;
    loop {
        let mut free: Vec<String> = names
            .iter()
            .map(|name| format!("{name}{suffix}"))
            .filter(|candidate| !taken(&candidate.to_ascii_lowercase()))
            .collect();
        if !free.is_empty() {
            let random = u64::from_le_bytes(random_bytes());
            return free.swap_remove((random % free.len() as u64) as usize);
        }
        suffix = format!("-{next}");
        next += 1;
    }
}

#[cfg(test)]
mod tests {
    use serde_json::Value;

    use super::super::{Recorded, Relay, RoomAction, SessionInfo};
    use super::*;
    use crate::config::RelayConfig;
    use crate::store::Store;

    /// The first letter of `name`, and its letters without vowels and `y`, doubled ones once.
    fn skeleton(name: &str) -> (char, String) {
        let lower = name.to_ascii_lowercase();
        let mut consonants: Vec<char> = lower.chars().filter(|c| !"aeiouy".contains(*c)).collect();
        consonants.dedup();
        (
            lower.chars().next().unwrap(),
            consonants.into_iter().collect(),
        )
    }

    fn levenshtein(a: &str, b: &str) -> usize {
        let (a, b) = (a.to_ascii_lowercase(), b.to_ascii_lowercase());
        let mut row: Vec<usize> = (0..=b.len()).collect();
        for (i, x) in a.bytes().enumerate() {
            let mut diagonal = row[0];
            row[0] = i + 1;
            for (j, y) in b.bytes().enumerate() {
                let above = row[j + 1];
                row[j + 1] = (above + 1)
                    .min(row[j] + 1)
                    .min(diagonal + usize::from(x != y));
                diagonal = above;
            }
        }
        row[b.len()]
    }

    #[test]
    fn names_are_short_and_easy_to_tell_apart() {
        assert_eq!(
            (
                levenshtein("Milo", "mila"),
                levenshtein("Jan", "Janek"),
                levenshtein("Otto", "Hugo")
            ),
            (1, 2, 3)
        );
        assert_eq!(
            (skeleton("Maya"), skeleton("Hanna")),
            (skeleton("Mia"), skeleton("Hana"))
        );

        assert!(NAMES.len() >= 300, "{}", NAMES.len());
        for name in ["Milo", "Nora", "Hugo", "Vera", "Otto"] {
            assert!(NAMES.contains(&name), "{name}");
        }
        for (i, name) in NAMES.iter().enumerate() {
            assert!((3..=6).contains(&name.len()), "{name}");
            assert!(name.starts_with(|c: char| c.is_ascii_uppercase()), "{name}");
            assert!(name[1..].bytes().all(|b| b.is_ascii_lowercase()), "{name}");
            for other in &NAMES[i + 1..] {
                assert!(
                    levenshtein(name, other) >= 2,
                    "{name} and {other} differ in one letter"
                );
                assert_ne!(
                    skeleton(name),
                    skeleton(other),
                    "{name} and {other} sound alike"
                );
            }
        }
    }

    #[test]
    fn picks_skip_taken_names_and_fall_back_to_a_number() {
        let names = ["Milo", "Nora", "Otto"];
        let mut taken = HashSet::from(["nora".to_owned()]);
        let mut picked = Vec::new();
        for _ in 0..7 {
            let handle = pick(&names, |candidate| taken.contains(candidate));
            assert!(taken.insert(handle.to_ascii_lowercase()), "{handle} twice");
            picked.push(handle);
        }
        for (round, expected) in [
            (0..2, vec!["Milo", "Otto"]),
            (2..5, vec!["Milo-2", "Nora-2", "Otto-2"]),
        ] {
            let mut round = picked[round].to_vec();
            round.sort();
            assert_eq!(round, expected);
        }
        assert!(
            picked[5..].iter().all(|handle| handle.ends_with("-3")),
            "{picked:?}"
        );
    }

    #[test]
    fn picks_are_random() {
        let picked: HashSet<String> = (0..50).map(|_| pick(NAMES, |_| false)).collect();
        assert!(picked.len() > 1);
    }

    #[test]
    fn handles_are_looked_up_ignoring_case() {
        let mut handles = Handles::default();
        handles.insert("sess-a".into(), "Milo".into());
        assert_eq!(
            (handles.of("sess-a"), handles.of("sess-b")),
            (Some("Milo"), None)
        );
        assert_eq!(
            (handles.session("mILO"), handles.session("Nora")),
            (Some("sess-a"), None)
        );
        let avoid: HashSet<String> = NAMES
            .iter()
            .skip(2)
            .map(|name| name.to_ascii_lowercase())
            .collect();
        handles.insert("sess-b".into(), NAMES[0].into());
        assert_eq!(handles.pick(&avoid), NAMES[1]);
    }

    /// Every name but `free`, each with a session of its own that is long gone.
    fn all_but(free: &[&str]) -> Vec<(String, String)> {
        let used = NAMES.iter().filter(|name| !free.contains(name));
        used.map(|name| (format!("gone-{name}"), name.to_string()))
            .collect()
    }

    fn relay_with_free(free: &[&str]) -> Relay {
        let relay = Relay::new(RelayConfig::default());
        for (session, handle) in all_but(free) {
            relay.lock().labels.handles.insert(session, handle);
        }
        relay
    }

    fn recorded(project: &str) -> Option<Recorded> {
        Some(Recorded {
            device: "laptop".into(),
            name: None,
            title: None,
            project: Some(project.into()),
        })
    }

    #[test]
    fn a_handle_is_never_given_to_another_session() {
        let relay = relay_with_free(&["Milo"]);
        let act = |room: &str, session: &str, action: RoomAction| {
            relay
                .set_room_member(room, session, recorded("widgets"), None, action, None)
                .unwrap();
            relay.handle(session).unwrap()
        };
        assert_eq!(act("team", "sess-a", RoomAction::Join), "Milo");
        act("team", "sess-a", RoomAction::Leave);
        relay.delete_room("team").unwrap();
        let second = act("other", "sess-b", RoomAction::Represent);
        assert!(second.ends_with("-2"), "{second}");
        assert_eq!(act("other", "sess-a", RoomAction::Join), "Milo");
    }

    #[test]
    fn names_of_devices_and_projects_are_skipped() {
        // With one name free, `sess-a` gets it unless `setup` makes it the name of something else.
        let given = |setup: &dyn Fn(&Relay), own: &str, other: &str| {
            let relay = relay_with_free(&["Milo"]);
            setup(&relay);
            let members = [
                ("sess-a".to_owned(), recorded(own)),
                ("sess-b".to_owned(), recorded(other)),
            ];
            relay.save_room("team", None, &members).unwrap();
            relay.handle("sess-a").unwrap()
        };
        let online = |relay: &Relay| {
            let connection = relay.connect("laptop", "hash".into()).unwrap();
            let info = serde_json::json!({ "id": "online", "cwd": "/w", "project": "milo", "host": "h",
                "state": "idle", "relayVersion": "1" });
            relay
                .hello(
                    connection.id,
                    SessionInfo::parse(Some(&info)).unwrap(),
                    None,
                )
                .unwrap();
        };
        assert_eq!(given(&|_| {}, "widgets", "widgets"), "Milo");
        for (case, handle) in [
            (
                "a device",
                given(
                    &|relay| relay.rename("laptop", "MILO"),
                    "widgets",
                    "widgets",
                ),
            ),
            (
                "an online session's project",
                given(&online, "widgets", "widgets"),
            ),
            ("its own project", given(&|_| {}, "milo", "widgets")),
            (
                "another member's project",
                given(&|_| {}, "widgets", "Milo"),
            ),
        ] {
            assert!(handle.ends_with("-2"), "{case}: {handle}");
        }
    }

    #[test]
    fn members_from_before_handles_get_theirs_at_startup_in_joining_order() {
        let dir = tempfile::tempdir().unwrap();
        let store = Store::open(dir.path()).unwrap();
        store
            .write(|tx| {
                for (session, handle) in all_but(&["Milo", "Nora"]) {
                    tx.execute(
                        "INSERT INTO relay_handles (session_id, handle, assigned_at) VALUES (?1, ?2, 0)",
                        [session, handle],
                    )?;
                }
                tx.execute_batch(
                    r#"INSERT INTO relay_rooms (name, created_at, updated_at, next_seq) VALUES ('a', 1, 1, 2), ('b', 1, 1, 1);
                       INSERT INTO relay_room_members (room, session_id, joined_at) VALUES
                           ('a', 'first', 40), ('a', 'last', 30), ('b', 'first', 10), ('b', 'second', 20);
                       INSERT INTO relay_room_messages
                           (room, seq, id, from_json, text, mentions_json, notified_json, urgent, hops, at)
                       VALUES ('a', 1, 'm1', '{"kind":"session","sessionId":"left","device":"d","project":"p"}', 'old',
                           '["last"]', '[{"sessionId":"last"}]', 0, 1, 1);"#,
                )
            })
            .unwrap();
        let open = || {
            let relay = Relay::open(RelayConfig::default(), store.clone()).unwrap();
            let handles = ["first", "second", "last"].map(|session| relay.handle(session).unwrap());
            (
                relay.room("a", 1, 0).unwrap(),
                relay.handle("left"),
                handles,
            )
        };
        let (room, left, handles) = open();
        let mut plain = handles[..2].to_vec();
        plain.sort();
        assert_eq!(plain, ["Milo", "Nora"], "the two that joined first");
        assert!(handles[2].ends_with("-2"), "{handles:?}");
        assert_eq!(
            left, None,
            "a session that left before the upgrade is in no room"
        );
        // History from before the upgrade shows them.
        let old = &room["messages"][0];
        assert_eq!(
            old["notified"][0]["handle"],
            Value::from(handles[2].as_str()),
            "{old}"
        );
        assert!(old["from"].get("handle").is_none(), "{old}");
        // The next start finds the same ones.
        assert_eq!(open().2, handles);
    }
}
