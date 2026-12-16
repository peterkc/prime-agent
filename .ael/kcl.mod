[package]
name = "prime_agent"
edition = "v0.13.3"
version = "0.1.0"

[dependencies]
ael = { path = ".gen/ael" }

[ael]
# At each level, ignore siblings of the path to the two owned daemon files.
# Test bindings can still resolve in ignored files.
ignore = [
  "{[!p]*,p[!a]*,p,pa[!c]*,pa,pac[!k]*,pac,pack[!a]*,pack,packa[!g]*,packa,packag[!e]*,packag,package[!s]*,package,packages?*}",
  "{[!p]*,p[!a]*,p,pa[!c]*,pa,pac[!k]*,pac,pack[!a]*,pack,packa[!g]*,packa,packag[!e]*,packag,package[!s]*,package,packages?*}/**",
  "packages/{[!c]*,c[!o]*,c,co[!d]*,co,cod[!i]*,cod,codi[!n]*,codi,codin[!g]*,codin,coding[!-]*,coding,coding-[!a]*,coding-,coding-a[!g]*,coding-a,coding-ag[!e]*,coding-ag,coding-age[!n]*,coding-age,coding-agen[!t]*,coding-agen,coding-agent?*}",
  "packages/{[!c]*,c[!o]*,c,co[!d]*,co,cod[!i]*,cod,codi[!n]*,codi,codin[!g]*,codin,coding[!-]*,coding,coding-[!a]*,coding-,coding-a[!g]*,coding-a,coding-ag[!e]*,coding-ag,coding-age[!n]*,coding-age,coding-agen[!t]*,coding-agen,coding-agent?*}/**",
  "packages/coding-agent/{[!s]*,s[!r]*,s,sr[!c]*,sr,src?*}",
  "packages/coding-agent/{[!s]*,s[!r]*,s,sr[!c]*,sr,src?*}/**",
  "packages/coding-agent/src/{[!m]*,m[!o]*,m,mo[!d]*,mo,mod[!e]*,mod,mode[!s]*,mode,modes?*}",
  "packages/coding-agent/src/{[!m]*,m[!o]*,m,mo[!d]*,mo,mod[!e]*,mod,mode[!s]*,mode,modes?*}/**",
  "packages/coding-agent/src/modes/{[!d]*,d[!a]*,d,da[!e]*,da,dae[!m]*,dae,daem[!o]*,daem,daemo[!n]*,daemo,daemon?*}",
  "packages/coding-agent/src/modes/{[!d]*,d[!a]*,d,da[!e]*,da,dae[!m]*,dae,daem[!o]*,daem,daemo[!n]*,daemo,daemon?*}/**",
  "packages/coding-agent/src/modes/daemon/{[!d]*,d[!a]*,d,da[!e]*,da,dae[!m]*,dae,daem[!o]*,daem,daemo[!n]*,daemo,daemon[!-]*,daemon,daemon-[!s]*,daemon-,daemon-s[!ou]*,daemon-s,daemon-so[!c]*,daemon-so,daemon-soc[!k]*,daemon-soc,daemon-sock[!e]*,daemon-sock,daemon-socke[!t]*,daemon-socke,daemon-socket[!.]*,daemon-socket,daemon-socket.[!t]*,daemon-socket.,daemon-socket.t[!s]*,daemon-socket.t,daemon-socket.ts?*,daemon-su[!p]*,daemon-su,daemon-sup[!e]*,daemon-sup,daemon-supe[!r]*,daemon-supe,daemon-super[!v]*,daemon-super,daemon-superv[!i]*,daemon-superv,daemon-supervi[!s]*,daemon-supervi,daemon-supervis[!o]*,daemon-supervis,daemon-superviso[!r]*,daemon-superviso,daemon-supervisor[!.]*,daemon-supervisor,daemon-supervisor.[!t]*,daemon-supervisor.,daemon-supervisor.t[!s]*,daemon-supervisor.t,daemon-supervisor.ts?*}",
  "packages/coding-agent/src/modes/daemon/{[!d]*,d[!a]*,d,da[!e]*,da,dae[!m]*,dae,daem[!o]*,daem,daemo[!n]*,daemo,daemon[!-]*,daemon,daemon-[!s]*,daemon-,daemon-s[!ou]*,daemon-s,daemon-so[!c]*,daemon-so,daemon-soc[!k]*,daemon-soc,daemon-sock[!e]*,daemon-sock,daemon-socke[!t]*,daemon-socke,daemon-socket[!.]*,daemon-socket,daemon-socket.[!t]*,daemon-socket.,daemon-socket.t[!s]*,daemon-socket.t,daemon-socket.ts?*,daemon-su[!p]*,daemon-su,daemon-sup[!e]*,daemon-sup,daemon-supe[!r]*,daemon-supe,daemon-super[!v]*,daemon-super,daemon-superv[!i]*,daemon-superv,daemon-supervi[!s]*,daemon-supervi,daemon-supervis[!o]*,daemon-supervis,daemon-superviso[!r]*,daemon-superviso,daemon-supervisor[!.]*,daemon-supervisor,daemon-supervisor.[!t]*,daemon-supervisor.,daemon-supervisor.t[!s]*,daemon-supervisor.t,daemon-supervisor.ts?*}/**",
]
