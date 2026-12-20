-- The application can migrate its own database but cannot administer the cluster.
\getenv password BORD_DB_PASSWORD
CREATE ROLE bord LOGIN PASSWORD :'password';
ALTER DATABASE bord OWNER TO bord;
