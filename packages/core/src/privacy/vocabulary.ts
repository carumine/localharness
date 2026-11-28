/**
 * The public vocabulary of the privacy scanner: words that say nothing about
 * whose code this is.
 *
 * A workspace identifier is reported only when at least one of its parts is
 * NOT here: `UserService` names nothing private, `ZephyrLedgerService` does.
 * The list holds ordinary English and programming words, the names of public
 * technologies and organisations, and the file names every project has. A
 * private word missing from it is reported (the safe error); a public word
 * missing from it can be added per profile with `privacy.allowedTerms`.
 */

const WORDS = `
a about above abstract accept access account accounts action actions active activity adapter adapters add address admin
after agent aggregate alert alerts all allow alpha analytics and annotation any api apis app application applications apply
approval archive area args argument arguments array as assert asset assets async attribute attributes audit auth author
authentication authorization auto available await back backend background backup bad balance bank base basic batch bean
beans before begin beta between big billing binary bind block blocks body boot bootstrap bot bounded box branch broker
browser buffer bug build builder builders bundle business button by cache calculate calendar call callback cancel card
cart case catalog category center chain change changes channel chart chat check checkout child circuit class classes
clean clear client clients clock close cloud cluster code codec collection column command commands comment commit common
company compare compile component components compose compute concurrent condition config configs configuration confirm
connect connection connector console constant constants consumer consumers contact container content context contract
control controller controllers convert converter cookie copy core count counter country create credit cron crypto
current custom customer customers daily dashboard data database date day debug decimal decision decoder default defaults
definition delete delivery demo deploy deployment design detail details dev develop device dialog diff digest direct
directive directory disable discount dispatch display document documents domain done download draft driver dto dtos
dummy dump duration dynamic edit editor element email embedded empty enable encoder end endpoint engine entities entity
entry enum environment error errors event events example examples exception exceptions exchange execute executor exit
export extension external extra factory fail failure fake feature features feed fetch field fields file files filter
filters final find first fix fixture fixtures flag flow folder font form format forms frame free front frontend full
function functions gateway general generate generator generic get global graph grid group groups guard handler handlers
hash header headers health helper helpers history home hook hooks host hosts hour html http https icon id identity
image images impl import inbound incoming index info init initial inline input insert install instance integration
interceptor interface interfaces internal invoice invoices item items job jobs join json key keys kind label language
last launcher layer layout ledger legacy level lib library license limit line link list listener listeners load loader
local locale lock log logger logging login logout lookup loop main manager map mapper mappers mapping market master match
max media member menu merge message messages meta metadata method metric metrics middleware migration migrations min
mock mocks modal mode model models module modules monitor month move multi name names native nav navigation network new
next node none notification notifications null number object objects offer old open operation operator option options
order orders org outbound outgoing output owner package packages page pages panel param params parent parse parser part
partner password patch path payment payments pending permission permissions persistence person pipe pipeline place plan
platform plugin plugins point policy poll pool port portal post power prefix preview price pricing primary print private
process processor product products profile profiles project projects property properties protocol provider providers
proxy public publish publisher pull push query queue quote random range rate read reader receipt receive record records
redirect reference refresh region register registry release remote remove render renderer replay report reports
repository repositories request requests reset resolver resource resources response rest result results retry return
review role roles root route router routes routing rule rules run runner runtime safe sale sample samples save scan
schedule scheduler schema scope screen script scripts search secret section secure security seed select send sender
sequence serial server servers service services session sessions set setting settings setup shared shell shipping shop
show sign signal simple single site size snapshot socket source spec split stack stage start state static status step
stock storage store stream string strings stub style styles sub submit subscription success summary support swap switch
sync system table tag tags target task tasks tax template templates tenant test tests text theme thread ticket time
timer to token tool tools top topic trace track transaction transactions transfer transform transport tree trigger type
types ui unit update upload url user users util utils validate validation validator value values vendor version view
viewer views wallet watch web webhook widget window worker workers workflow wrapper write writer xml yaml year zone
readme changelog contributing makefile dockerfile jenkinsfile procfile gemfile rakefile vagrantfile license notice
tsconfig jsconfig eslint eslintrc prettierrc editorconfig gitignore gitattributes dockerignore npmrc nvmrc browserslist
pom mvnw gradlew gradle settings karma protractor webpack rollup vite vitest jest babel postcss tailwind biome nodemon
src lib bin obj out dist build target tmp temp spec specs mocks fixtures resources assets public static vendor docs doc
main java kotlin scala groovy python go rust ruby php csharp dotnet swift typescript javascript node nodejs npm pnpm yarn
maven ant ivy sbt spring springframework boot cloud quarkus micronaut jakarta javax servlet jpa jdbc jms jaxrs cdi ejb
hibernate jackson fasterxml lombok projectlombok slf4j logback log4j junit jupiter mockito assertj hamcrest testcontainers
apache commons guava google github gitlab bitbucket atlassian jira confluence eclipse jboss redhat wildfly payara glassfish
tomcat jetty undertow netty reactor webflux reactive rxjs ngrx angular react vue svelte nextjs nuxt primeng primeflex
material bootstrap jquery lodash moment dayjs express nestjs fastify koa deno bun electron vscode
kafka zookeeper debezium rabbitmq activemq artemis pulsar nats redis memcached elasticsearch elastic opensearch kibana
logstash solr lucene postgres postgresql mysql mariadb oracle sqlserver mssql sqlite mongo mongodb cassandra couchbase
neo4j dynamodb liquibase flyway keycloak oauth oauth2 oidc openid saml ldap jwt jwks kerberos vault consul
docker podman compose kubernetes k8s helm kustomize openshift rancher istio envoy traefik nginx haproxy apache2 httpd
terraform ansible puppet chef argo argocd tekton jenkins circleci travis sonar sonarqube nexus artifactory harbor
prometheus grafana loki tempo jaeger zipkin opentelemetry otel micrometer actuator resilience4j hystrix feign eureka
openapi swagger graphql grpc protobuf avro thrift soap wsdl rest restful json yaml toml csv xml html css scss sass less
camunda kogito drools jbpm bpmn dmn cmmn zeebe pentaho kettle spoon carte airflow spark hadoop hive flink beam
outbox saga cqrs ddd hexagonal microservice microservices monolith mfe microfrontend federation webcomponents
aws amazon azure microsoft gcp linux ubuntu debian alpine windows macos unix posix bash zsh powershell systemd cron
anthropic claude openai llama ollama mistral qwen huggingface localharness
payout refund settlement reconciliation remittance onboarding procurement inventory warehouse logistics booking
reservation claim premium loan mortgage insurance payroll salary employee crm erp accounting finance treasury
utf ascii unicode base64 sha md5 hmac aes rsa tls ssl ssh https http2 websocket sse cors csrf xss
`;


/**
 * Ordinary English of technical prose. Without it the parts of a compound
 * name ("RestartGate", "HalfDoneRename") were reported as private whenever a
 * question used the plain word (measured: 5 of 10 clean questions).
 */
const GENERAL = `
able absence absent accent accept accepted acceptance accident accord according account accuracy accurate achieve
acknowledge acquire across act acting actual actually adapt added adding addition additional adequate adjust
adjustment admit adopt advance advanced advantage adversarial advice advise affect affected after afterwards again
against age agent agentic aggregate ago agree agreement ahead aim air alarm align alive allocate allocation allowed
almost alone along already also alter alternate alternative although always amount analysis analyze anchor angle
announce annotate another answer anticipate anyone anything anyway anywhere apart appear append appendix applicable
approach appropriate approve approximate arbitrary architecture area argue arise armed around arrange arrival arrive
article artifact artifacts aside ask asked asking aspect assemble assess assign assist assume assumption atomic
attach attached attachment attachments attack attempt attend attention attract audience augment authority automate
automatic availability average avoid aware away axis backlog backoff balance band bar bare barrier based baseline
basis bear beat become becomes begin beginning behave behavior behaviour behind being belong below bench benchmark
benefit best better beyond bias big bind bit blank blind bloat board body boost both bottom bound boundary bounded
brave break bridge brief bring broad broken browse bucket budget bulk bundle burden burst busy bytes cadence call
calm cancellation candidate cannot capability capabilities capable capacity capture care careful carry cascade
catch cause caution ceiling cell central certain chain chance changed changing chapter character charge cheap
choice choose chosen chunk circle cite claim clarify classic clause clear clearly climb clone closed closer
cluster coarse coherent cold collapse collect collision combine come comfortable command commit committed common
communicate community compact compaction comparable compatibility compatible compete competitor complain complete
completely complex complexity compliance component compose composer composite comprehensive compress concept
conceptual concern concise conclude conclusion concrete concurrency conduct confidence confident confidential
conflict confuse connect consent consequence conservative consider consistency consistent constant constraint
construct consult consultant consume continuation continue continuity contrast contribute conversation convention
coordinate coordinator copy corner corpus correct correction correctness cost could counterpart couple course cover
coverage crash creation criteria critical cross crowd crucial cursor curve cut cycle damage danger dangling dark
deadline deal dear debt decide decrease dedicated deep defect defend defer defined definitely degeneration degrade
degree delay delegate delegation deliberate deliver demand dense deny depend dependency dependent depth derive
describe description deserve designed desire desktop despite destination destroy detect determine diagnosis
diagnostic diagnostics differ difference different difficult dimension direction dirty disable disagree discover
discuss disk distance distinct distribute divide doctor does doing dominate double doubt down draw drift drive drop
dry due duplicate durability during duty each eager early ease easy edge effect effective efficient effort either
elapsed else elsewhere emerge emit employ enable encode encrypted end ending enforce engine enhance enough ensure
enter entire environment epoch equal equivalent escape escaping essential establish estimate evaluate even ever
every evidence exact exactly examine exceed except excess exclude exec execution exist existing expand expect
expected expensive experience experiment expert explain explicit explore expose express extend extent extract
face fact factor fair fall false familiar far fast fault fear feasible feel fetch few fill final finally fine finish
fire firm first fit fixed flat flexible flicker flip float flood focus fold follow following footprint force forget
fork formal former forward found foundation fragile frame framework framing frequent fresh friction full fully fuzz
gain gap gather gave gentle give given glob goal goes going good grace gradual grant great greater gross ground grow
growth guarantee guess guide habit half halt hand handle handoff hang happen happy hard harm harness have head
headless heavy held help helpful hidden hide high highlight hint hit hold hole honest hope horizon hostile hot huge
human hunk hunks idea ideal identical identify idle ignore illegal immediate impact implement implicit imply
important impose improve include incomplete increase incremental indeed independent indicate individual infer
influence inform initially inner insight inspect instead instructions intend intent interest intermediate interval
introduce invalid invariant invest investigate invoke involve isolate isolation issue journal judge jump just keep
kept kill know knowledge known lack large largely late latency later latest launch lead leak lean learn least leave
left legal length less lesson let letter lifecycle lifetime light like likely limited linear linger little live
long longer look loose lose loss lost low lower machine made maintain major make manage manual many mark mass match
material matter maximum maybe mean meaning measure mechanism meet memory mention mentions merely meter middle might
mind minimal minor miss missing mistake mitigate mix moderate modern modest modify moment more most mostly much
multiple must mutate narrow natural near nearly necessary need negative neither never nevertheless nice night
nobody noise normal note nothing notice notifier notify now nuance numerous obey observation observe obtain obvious
occasional occur odd often okay once only onto open opposite optimal optional ordinary organize origin original
other otherwise ought outcome outcomes outer outside over overall overhead overlap own pace pair parallel parity
partial particular party pass passive past pattern pause peak peer perform perhaps period persist pick picker piece
plain planned plenty plus positive possible potential practice precise predict prefer preference preferences
preflight prepare presence present presentation preserve press pressure prevent previous primitive primitives
prior privacy probably probe probes problem procedure produce progress projection promise prompt proof proper
propose prose prove purpose put quality question quick quickly quiet quite race raise rare rather raw reach react
real realistic reality really reason reasonable reasoning rebuild recent recheck recognize recommend recover
recovery reduce redundant refer reflect regex regular reject relate relative relevant reliable rely remain remember
remind reminder rename repeat replace reply represent require rerun resolve respect respond responsibility
responsive rest restart restore restrict retain retention retrieval reuse reveal reverse revert rich right ring
rise risk robust rough round rule run running safely safety same scale scannable scanner scenario scenarios score
scratch scroll seam second seem seen select self send sense sensitive separate serious serve shape shapes share
sharp shift short shortcut shortcuts should shutdown side sidebar sign silent similar simply since sink sit size
skip slash slight slow small smart smoke smooth soft solid solution solve some something sometimes somewhere soon
sort sound space spawn speak speaker special specific speed spend spot spread stable stagnation stake stale stand
standalone standard start startup stats stay steady still stop straight strategy stress strict strong structure
stuck study subject subtle succeed such suffer suggest suite summarize superfluous supply suppose sure surface
surprise suspect sustain symbol syntax tail take talk tame task teach team technique tell tend term terminal
textual than that their them then there these they thing think third this those though through throughout throw
thus tight tiny together tolerate total touch toward trade traffic trap treat trial trick trouble true trust try
tune turn twice typical under understand undo unexpected unique unit unknown unless unlike unresolved until unusual
upgrade upon upper urgent usage usual usually utility vague valid vanished variant various vast verbatim verify very
via visible vision vital vocabulary voice volume wait walk want warm warn warning warnings waste wave weak weight
well were what whatever when where whether which while whole whom whose why wide will wise wish with within without
word work working workspace world worry
gate orchestrator orchestration transcript transcription chrome cipher embedding embeddings english filesystem keyring
markdown microphone migrate speech stdio wasm webview canary canaries duckduckgo firefox safari edge worse worst worth would wrap wrong yet yield your zero
`;

/** Italian words of business code (routes, modules, tables) that name no client. */
const ITALIAN = `
accesso accessi anagrafica anagrafiche archivio archivi attivita autorizzazione autorizzazioni avviso avvisi banca
cliente clienti codice codici configurazione contratto contratti controllo dati dettaglio dettagli documento documenti
elenco elenchi errore errori esito esiti fattura fatture file flusso flussi gestione indirizzo indirizzi inserimento
istanza istanze lavoro lista modifica modulo moduli notifica notifiche nuovo operatore operatori ordine ordini
pagamento pagamenti pagina pagine parametro parametri piano piani pratica pratiche prenotazione prenotazioni prodotto
prodotti profilo profili progetto progetti protocollo registro report ricerca richiesta richieste riepilogo risorsa
risorse ruolo ruoli scheda schede servizio servizi sessione sistema sistemi stato stati storico tabella tabelle
tipo tipi tipologia utente utenti utenza utenze valore valori verifica verifiche versione voce voci
`;

const COMMON = new Set(`${WORDS} ${GENERAL} ${ITALIAN}`.split(/\s+/u).filter((word) => word !== ""));

/** True for a word of the public vocabulary (case-insensitive). */
export function isCommonWord(word: string, allowed?: ReadonlySet<string>): boolean {
  const lower = word.toLowerCase();
  if (COMMON.has(lower) || allowed?.has(lower)) return true;
  // Plurals and short inflections of a common word are common too.
  for (const suffix of ["s", "es", "ed", "ing", "er", "ers"]) {
    if (lower.endsWith(suffix) && COMMON.has(lower.slice(0, -suffix.length))) return true;
  }
  // Numbers, versions and one-letter fragments name nothing.
  return /^\d+$/u.test(lower) || lower.length < 3;
}

/** The parts of an identifier: camelCase, PascalCase, snake_case, kebab-case, dotted, digits apart. */
export function identifierParts(name: string): string[] {
  return name
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replace(/(\p{L})(\p{N})/gu, "$1 $2")
    .replace(/(\p{N})(\p{L})/gu, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter((part) => part !== "");
}

/** True when an identifier carries at least one part outside the public vocabulary. */
export function isDistinctive(name: string, allowed?: ReadonlySet<string>): boolean {
  return identifierParts(name).some((part) => !isCommonWord(part, allowed));
}
